import Editor from "@monaco-editor/react";
import { configureMonaco } from "./monaco.ts";

export interface CodeEditorProps {
  value: string;
  onChange(value: string): void;
  onRun(): void;
}

export function CodeEditor({ value, onChange, onRun }: CodeEditorProps) {
  // Monaco is configured once, module-side (monaco.ts); beforeMount registers
  // the declarations before the model is created.
  const handleMount = () => configureMonaco();

  return (
    <div className="editor" data-testid="script-editor">
      <Editor
        defaultLanguage="javascript"
        value={value}
        onChange={(next) => onChange(next ?? "")}
        beforeMount={handleMount}
        onMount={(_editor, monaco) => {
          // Ctrl/Cmd+Enter runs the script, mirroring the Run button.
          _editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, onRun);
        }}
        theme="vs-dark"
        options={{
          minimap: { enabled: false },
          fontSize: 12,
          scrollBeyondLastLine: false,
          automaticLayout: true,
          tabSize: 2,
        }}
      />
    </div>
  );
}
