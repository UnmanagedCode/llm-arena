#!/usr/bin/env python3
"""Convert Claude Code session .jsonl logs into human-readable Markdown.

Usage:
    python3 jsonl_to_md.py <input.jsonl> [output.md]   # single file
    python3 jsonl_to_md.py logs/*.jsonl                # many files (shell glob)
    python3 jsonl_to_md.py "logs/*.jsonl"              # many files (quoted glob)

For a single input you may pass an explicit output path. With multiple inputs,
each <name>.jsonl is written next to it as <name>.md.
"""

import glob
import json
import sys
from pathlib import Path


def fmt_value(v, indent=0):
    """Render a tool input/JSON value compactly but readably."""
    if isinstance(v, str):
        # Keep multi-line strings as fenced blocks when long
        if "\n" in v or len(v) > 200:
            return "\n```\n" + v.rstrip("\n") + "\n```"
        return v
    return "\n```json\n" + json.dumps(v, indent=2, ensure_ascii=False) + "\n```"


def stringify_content(content):
    """Turn a tool_result content (str or list of blocks) into plain text."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for blk in content:
            if not isinstance(blk, dict):
                parts.append(str(blk))
            elif blk.get("type") == "text":
                parts.append(blk.get("text", ""))
            elif blk.get("type") == "tool_reference":
                parts.append(f"- (tool available) `{blk.get('tool_name', '')}`")
            else:
                parts.append(json.dumps(blk, ensure_ascii=False))
        return "\n".join(parts)
    return json.dumps(content, ensure_ascii=False)


def fenced(text, lang=""):
    text = (text or "").rstrip("\n")
    return f"```{lang}\n{text}\n```"


def convert(in_path: Path, out_path: Path):
    lines = []
    # Map tool_use_id -> tool name so results can be labelled.
    tool_names = {}

    with in_path.open() as f:
        records = [json.loads(ln) for ln in f if ln.strip()]

    lines.append(f"# Session Transcript: {in_path.name}\n")

    for rec in records:
        rtype = rec.get("type")
        subtype = rec.get("subtype", "")

        if rtype == "system" and subtype == "init":
            lines.append("## Session Start\n")
            lines.append(f"- **Model:** {rec.get('model', '?')}")
            lines.append(f"- **Working dir:** `{rec.get('cwd', '?')}`")
            lines.append(f"- **Session ID:** `{rec.get('session_id', '?')}`")
            lines.append(f"- **Permission mode:** {rec.get('permissionMode', '?')}")
            lines.append(f"- **Version:** {rec.get('claude_code_version', '?')}")
            mcp = ", ".join(m.get("name", "?") for m in rec.get("mcp_servers", []))
            if mcp:
                lines.append(f"- **MCP servers:** {mcp}")
            lines.append("")

        elif rtype == "system" and subtype == "thinking_tokens":
            # High-frequency noise — skip in the readable output.
            continue

        elif rtype == "rate_limit_event":
            info = rec.get("rate_limit_info", {})
            lines.append(f"> ⏳ _Rate limit event: {json.dumps(info, ensure_ascii=False)}_\n")

        elif rtype == "assistant":
            for blk in rec.get("message", {}).get("content", []):
                if not isinstance(blk, dict):
                    continue
                bt = blk.get("type")
                if bt == "thinking":
                    think = blk.get("thinking", "").strip()
                    if think:
                        lines.append("### 🤔 Claude (thinking)\n")
                        lines.append("> " + think.replace("\n", "\n> "))
                        lines.append("")
                elif bt == "text":
                    text = blk.get("text", "").strip()
                    if text:
                        lines.append("### 🤖 Claude\n")
                        lines.append(text)
                        lines.append("")
                elif bt == "tool_use":
                    name = blk.get("name", "?")
                    tool_names[blk.get("id")] = name
                    lines.append(f"### 🔧 Tool Call: `{name}`\n")
                    inp = blk.get("input", {})
                    if inp:
                        lines.append(fenced(json.dumps(inp, indent=2, ensure_ascii=False), "json"))
                    lines.append("")

        elif rtype == "user":
            for blk in rec.get("message", {}).get("content", []):
                if isinstance(blk, str):
                    lines.append("### 👤 User\n")
                    lines.append(blk)
                    lines.append("")
                elif isinstance(blk, dict):
                    bt = blk.get("type")
                    if bt == "tool_result":
                        tid = blk.get("tool_use_id")
                        name = tool_names.get(tid, "")
                        label = f"`{name}`" if name else f"`{tid}`"
                        is_err = blk.get("is_error")
                        marker = "❌ Error" if is_err else "↩️ Result"
                        lines.append(f"### {marker} from {label}\n")
                        body = stringify_content(blk.get("content")).rstrip("\n")
                        if body:
                            # Already-markdown tool_reference lists shouldn't be fenced.
                            if body.lstrip().startswith("- (tool available)"):
                                lines.append(body)
                            else:
                                lines.append(fenced(body))
                        lines.append("")
                    elif bt == "text":
                        text = blk.get("text", "").strip()
                        if text:
                            lines.append("### 👤 User\n")
                            lines.append(text)
                            lines.append("")
                    else:
                        lines.append(fenced(json.dumps(blk, indent=2, ensure_ascii=False), "json"))
                        lines.append("")

        # Unknown types are silently skipped.

    out_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"Wrote {out_path} ({len(records)} records)")


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(1)

    # Expand any glob patterns the shell left unexpanded (e.g. quoted args).
    inputs = []
    explicit_out = None
    for a in args:
        matches = sorted(glob.glob(a))
        if matches:
            inputs.extend(Path(m) for m in matches)
        elif a.endswith(".md"):
            explicit_out = Path(a)
        else:
            inputs.append(Path(a))

    if not inputs:
        print("Error: no input files matched")
        sys.exit(1)

    # An explicit .md output is only honored for a single input.
    if explicit_out and len(inputs) == 1:
        convert(inputs[0], explicit_out)
        return
    if explicit_out:
        print("Warning: explicit output path ignored for multiple inputs")

    failures = 0
    for in_path in inputs:
        if not in_path.exists():
            print(f"Skipping {in_path}: not found")
            failures += 1
            continue
        try:
            convert(in_path, in_path.with_suffix(".md"))
        except Exception as e:  # keep going across a batch of files
            print(f"Failed {in_path}: {e}")
            failures += 1
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
