# TODOs

The requested features below were implemented in the initial ACP parity pass.

## 1. Complete the ACP session lifecycle — Done

Implement the applicable ACP `session/*` operations, including `session/close`, `session/list`, `session/load`, and `session/resume`. Use Pi's persisted sessions, replay loaded history correctly, advertise only implemented capabilities, and clean up each session independently.

## 2. Commands and reload — Done

Expose Pi's built-in, extension, prompt-template, and skill commands through ACP `available_commands_update`. Support command execution from ACP clients and add reload behavior that calls Pi's public reload API and refreshes the advertised commands and resources.

## 3. Pi TUI-like startup visibility — Done

At session startup, show the same concise resource summary a user sees in the Pi TUI. Include Pi's introductory help text and sections for loaded context files and extensions, for example:

```text
 Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.


[Context]
  AGENTS.md

[Extensions]
  subagent, tps.ts
```

Derive this from the Pi session/resource loader rather than duplicating discovery logic. Also account for other resource categories Pi displays, such as skills, when present.

## 4. ACP session config options — Done

Expose Pi session settings through ACP session config options, especially model and thinking level. Return current options when creating or loading sessions, implement config changes with Pi's public APIs, and publish updates when values or available choices change.

# Non-goals

- Do not add ACP permission requests. This adapter intentionally follows Pi's free-solo execution model.
