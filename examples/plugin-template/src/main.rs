// A cloud-wasm-gis plugin: the smallest module that honours the whole
// contract (docs/plugin-authoring.md, docs/ctx-api.md §5).
//
// The contract, in the order the host provides it:
//
//   argv  = ["plugin", <tool>, ...args]   — argv[1] is opts.tool from the script
//   env   = ["PLUGIN_TOOL=<tool>"]
//   fd 3  = /work, preopened             — inputs and params.json arrive here
//   stdin = empty, EOF
//
// Whatever this program creates under /work comes back to the script as
// `files`; anything the host put there on the way in (params.json, the inputs
// themselves) is filtered out of the harvest. Exit 0 means success; a non-zero
// exit is still a *result* — the script sees `code` and any files written
// before the failure.
//
// Build with ./build.sh (it adds the `cwgp` section that names the module).

use std::fs;

/// Where the host preopens the working directory. Relative paths work too
/// (the cwd is /work), but writing it out makes the sandbox boundary visible.
const WORK: &str = "/work";

fn main() {
    let argv: Vec<String> = std::env::args().collect();
    let tool = argv.get(1).cloned().unwrap_or_default();
    let args = &argv[2..];

    // PLUGIN_TOOL is the same fact as argv[1], for tools that only read env.
    let from_env = std::env::var("PLUGIN_TOOL").unwrap_or_default();

    match tool.as_str() {
        "echo" => echo(args),
        "copy" => copy(args),
        "" => {
            eprintln!("usage: plugin <tool> [args]");
            eprintln!("tools: echo <text>, copy <input> <output>");
            std::process::exit(2);
        }
        other => {
            eprintln!("unknown tool {other:?} (PLUGIN_TOOL={from_env})");
            std::process::exit(2);
        }
    }
}

/// `echo <text>`: writes `params.json` (as the host wrote it) to out.json and
/// the text to out.txt — the smallest useful thing a plugin can do, and enough
/// to prove that files written here reach the script.
fn echo(args: &[String]) {
    let text = args.join(" ");
    let params = fs::read_to_string(format!("{WORK}/params.json")).unwrap_or_else(|_| "{}".to_string());

    let written = format!("{{\"tool\":\"echo\",\"text\":{},\"params\":{params}}}", json_string(&text));
    match fs::write(format!("{WORK}/out.json"), written) {
        Ok(()) => {}
        Err(error) => {
            eprintln!("cannot write /work/out.json: {error}");
            std::process::exit(1);
        }
    }
    if let Err(error) = fs::write(format!("{WORK}/out.txt"), &text) {
        eprintln!("cannot write /work/out.txt: {error}");
        std::process::exit(1);
    }
    println!("echoed {} bytes", text.len());
}

/// `copy <input> <output>`: reads an input the host placed in /work and writes
/// it back under a new name. This is the shape most real plugins take: read an
/// input, write an output, keep both inside the sandbox.
fn copy(args: &[String]) {
    let (input, output) = match args {
        [input, output] => (input, output),
        _ => {
            eprintln!("usage: copy <input> <output>");
            std::process::exit(2);
        }
    };
    // Only inside /work: the host's filesystem sandbox already refuses the
    // rest, and failing loudly here says why.
    let input_path = format!("{WORK}/{}", input.trim_start_matches('/'));
    let output_path = format!("{WORK}/{}", output.trim_start_matches('/'));
    let bytes = match fs::read(&input_path) {
        Ok(bytes) => bytes,
        Err(error) => {
            eprintln!("cannot read {input_path}: {error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = fs::write(&output_path, &bytes) {
        eprintln!("cannot write {output_path}: {error}");
        std::process::exit(1);
    }
    println!("copied {} bytes to {output}", bytes.len());
}

/// Enough JSON escaping for this template's one string field.
fn json_string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
