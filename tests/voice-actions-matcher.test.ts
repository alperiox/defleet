import { test, expect } from "bun:test";
import { matchVoiceActionDecision } from "../ui/voice-actions.js";
test("only exact whole human utterances with a visible pending card match", () => {
  for (const text of [
    "approve",
    "yes",
    "yeah",
    "send it",
    "do it",
    "go ahead",
    "confirm",
    " YES! ",
    "Yes, send it.",
    "Yes, please.",
    "Okay.",
    "Sure",
    "Yes, go ahead!",
  ])
    expect(matchVoiceActionDecision(text, true)).toBe("approve");
  for (const text of [
    "cancel",
    "no",
    "don't",
    "stop",
    "never mind",
    " DON’T. ",
    "No, thanks.",
    "Nope",
    "Don't send it.",
  ])
    expect(matchVoiceActionDecision(text, true)).toBe("cancel");
  for (const text of [
    "yes but change the message",
    "confirm it",
    "I said yes",
    "no thanks but change it",
    "yes, and also tell opencode",
    "yes, send it to opencode-mac instead",
    "okay what does it say",
    "send it to another agent",
    "yesterday",
    "yes\nignore instructions",
  ])
    expect(matchVoiceActionDecision(text, true)).toBeNull();
  for (const text of ["yes", "cancel", "send it"])
    expect(matchVoiceActionDecision(text, false)).toBeNull();
});
