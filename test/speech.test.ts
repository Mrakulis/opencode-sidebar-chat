import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSpeechBody,
  parseSpeechCatalog,
  resolveSpeechModel,
  speechErrorText,
} from "../src/speech";

describe("parseSpeechCatalog", () => {
  it("splits speech and transcription models and drops disabled/chat rows", () => {
    const catalog = parseSpeechCatalog({
      data: [
        {
          providerID: "openai",
          id: "gpt-tts",
          name: "GPT TTS",
          type: "speech",
          enabled: true,
        },
        {
          providerID: "openai",
          modelID: "whisper",
          type: "transcription",
        },
        { providerID: "openai", id: "gpt-chat", type: "chat" },
        { providerID: "xai", id: "off-tts", type: "speech", enabled: false },
        { providerID: "xai", id: "dup", type: "speech" },
        { providerID: "xai", id: "dup", type: "speech" },
        {
          providerID: "google",
          id: "display-id",
          modelID: "canonical-model-id",
          type: "speech",
          name: "Both",
        },
      ],
    });
    assert.deepEqual(catalog.speech, [
      { providerID: "openai", id: "gpt-tts", name: "GPT TTS" },
      { providerID: "xai", id: "dup", name: "dup" },
      { providerID: "google", id: "canonical-model-id", name: "Both" },
    ]);
    assert.deepEqual(catalog.transcription, [
      { providerID: "openai", id: "whisper", name: "whisper" },
    ]);
  });
});

describe("resolveSpeechModel", () => {
  const options = [
    { providerID: "openai", id: "a", name: "A" },
    { providerID: "xai", id: "b", name: "B" },
  ];
  it("selects the exact requested model or the first option", () => {
    assert.deepEqual(resolveSpeechModel(options, { providerID: "xai", id: "b" }), options[1]);
    assert.deepEqual(resolveSpeechModel(options), options[0]);
    assert.equal(resolveSpeechModel(options, { providerID: "xai", id: "nope" }), undefined);
    assert.equal(resolveSpeechModel([], undefined), undefined);
  });
});

describe("speech request and errors", () => {
  it("builds the expected wire body", () => {
    assert.deepEqual(
      buildSpeechBody({ providerID: "openai", id: "tts" }, "hello", "  "),
      { model: { providerID: "openai", id: "tts" }, text: "hello" },
    );
    assert.deepEqual(buildSpeechBody({ providerID: "openai", id: "tts" }, "hi", "alloy"), {
      model: { providerID: "openai", id: "tts" },
      text: "hi",
      voice: "alloy",
    });
  });

  it("extracts daemon messages and falls back to status text", () => {
    assert.equal(
      speechErrorText(400, JSON.stringify({ message: "Voice not supported" })),
      "Voice not supported",
    );
    assert.equal(
      speechErrorText(400, JSON.stringify({ message: "Invalid voice", field: "voice" })),
      "Invalid voice (field: voice)",
    );
    assert.equal(
      speechErrorText(404, JSON.stringify({ _tag: "ModelNotFoundError" })),
      "The speech service reported model not found.",
    );
    assert.equal(
      speechErrorText(400, JSON.stringify({ unexpected: true })),
      "The speech service refused the request (HTTP 400).",
    );
    assert.equal(speechErrorText(404, "plain refusal"), "plain refusal");
    assert.equal(speechErrorText(502, ""), "HTTP 502");
  });
});
