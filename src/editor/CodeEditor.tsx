import Editor, { type Monaco } from "@monaco-editor/react";
import { configureMonaco } from "./monaco.ts";

/** What the rest of the app may do to the editor: insert text at the cursor.
 *  The catalogue panel (#77) writes a call skeleton where the user is typing
 *  rather than at the end of the file. */
export interface CodeEditorApi {
  insertAtCursor(text: string): void;
}

export interface CodeEditorProps {
  value: string;
  onChange(value: string): void;
  onRun(): void;
  onReady?(api: CodeEditorApi): void;
}

export function CodeEditor({ value, onChange, onRun, onReady }: CodeEditorProps) {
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
        onMount={(editor, monaco: Monaco) => {
          // Ctrl/Cmd+Enter runs the script, mirroring the Run button.
          editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, onRun);
          onReady?.({
            insertAtCursor(text: string) {
              const selection = editor.getSelection();
              if (selection === null) return;
              editor.executeEdits("catalogue", [
                { range: selection, text, forceMoveMarkers: true },
              ]);
              editor.focus();
            },
          });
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
