/**
 * Uses another app through the driver a run is given: opens a small form, types a note into it, presses
 * its button, and returns a picture of the filled form. The form answers for itself, so a click or a key
 * that only looked delivered fails.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ComputerUseRunConfig } from "../src/domain/computer-use.ts";

const NOTE = "Hello from the agent";

const WINDOWS_FORM = `
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form -Property @{ Text = 'Check form'; Width = 420; Height = 200 }
$note = New-Object System.Windows.Forms.TextBox -Property @{ AccessibleName = 'Note'; Left = 20; Top = 30; Width = 360 }
$save = New-Object System.Windows.Forms.Button -Property @{ Text = 'Save'; Left = 20; Top = 80 }
$save.Add_Click({ [Console]::Out.WriteLine($note.Text); $form.Close() })
$form.Controls.AddRange(@($note, $save))
[void]$form.ShowDialog()
`;

function openForm(folder: string) {
  if (process.platform !== "win32") return spawn("zenity", ["--entry", "--title=Check form", "--text=Note", "--ok-label=Save"], { stdio: ["ignore", "pipe", "ignore"] });
  const script = path.join(folder, "form.ps1");
  writeFileSync(script, WINDOWS_FORM);
  return spawn("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script], { stdio: ["ignore", "pipe", "inherit"] });
}

type Element = { role: string; label: string; element_token: string };

export async function checkComputerUse(config: ComputerUseRunConfig, folder: string): Promise<Buffer> {
  assert.equal(config.status, "available", JSON.stringify(config));
  const { mcp } = config as Extract<ComputerUseRunConfig, { status: "available" }>;
  const form = openForm(folder);
  let said = "";
  form.stdout.on("data", (chunk) => { said += String(chunk); });
  const client = new Client({ name: "check", version: "0" });
  try {
    await client.connect(new StdioClientTransport({ command: mcp.command, args: mcp.args, env: { ...getDefaultEnvironment(), ...mcp.env } }));
    const call = async (name: string, args: object) => {
      const result = await client.callTool({ name, arguments: { ...args } });
      const content = result.content as { type: string; text?: string; data?: string }[];
      const text = content.map((block) => block.text ?? block.type).join(" ");
      console.log(`${name}:`, text.slice(0, 300).replaceAll("\n", " | "));
      assert.ok(!result.isError, `${name} failed: ${text}`);
      return { value: result.structuredContent as Record<string, unknown>, image: content.find((block) => block.type === "image")?.data };
    };
    const until = async <T,>(what: string, read: () => Promise<T | undefined> | T | undefined) => {
      for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 500))) {
        const value = await read();
        if (value) return value;
      }
      throw new Error(`Waited too long for ${what}.`);
    };
    const windowId = await until("the form's window", async () => {
      const { windows } = (await call("list_windows", { pid: form.pid })).value as { windows: { window_id: number; title: string }[] };
      return windows.find((window) => window.title === "Check form")?.window_id;
    });
    const target = { pid: form.pid, window_id: windowId };
    const look = () => call("get_window_state", { ...target, tree_format: "elements" });
    const element = async (label: string, role: RegExp) => {
      const { elements } = (await look()).value as { elements: Element[] };
      const found = elements.find((candidate) => candidate.label === label && role.test(candidate.role));
      assert.ok(found, `The form has no ${label}: ${JSON.stringify(elements)}`);
      return { ...target, element_token: found.element_token };
    };
    await call("type_text", { ...await element("Note", /edit|text/i), text: NOTE });
    const { image } = await look();
    assert.ok(image, "The driver took no picture of the form.");
    await call("click", await element("Save", /button/i));
    await until("the form to be saved", () => said.includes(NOTE));
    return Buffer.from(image, "base64");
  } finally {
    await client.close();
    form.kill();
  }
}
