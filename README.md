# AI Coding Tool

An extremely opinionated wrapper for Claude Code, Codex, and OpenCode. This project is always changing when I find things I like. 

## Install

You need [Git](https://git-scm.com/downloads) and at least one of [Claude Code](https://code.claude.com/docs/en/setup), [Codex](https://developers.openai.com/codex/cli), or [OpenCode](https://opencode.ai/docs/), signed in.

Then get the file for your computer from the [latest release](https://github.com/zyuapp/ai-coding-tool/releases/latest).

### macOS

Apple silicon only.

1. Download the `.dmg` and open it.
2. Drag AI Coding Tool to Applications, then open it.

### Linux

Files ending in `x86_64` or `amd64` are for Intel and AMD computers. The `arm64` ones are for ARM.

**AppImage**, which updates itself:

```bash
chmod +x AICodingTool-*.AppImage
./AICodingTool-*.AppImage
```

If it says `libfuse.so.2` is missing, install FUSE 2. On Ubuntu 24.04 and later, that is `sudo apt install libfuse2t64`.

**Debian and Ubuntu package**, which you update by installing the next one:

```bash
sudo apt install ./AICodingTool-*.deb
```

### Windows

64-bit Intel and AMD computers.

1. Download the `.exe` and open it.
2. The installer isn't signed yet, so Windows may warn you. Choose **More info**, then **Run anyway**.

Window capture, dictation, and the `aic` command aren't on Windows yet.

## First run

Open **Settings → Engines** to check that your engine is ready, then add a project and send a message.
