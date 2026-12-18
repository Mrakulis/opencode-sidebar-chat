import { useCallback, useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { audioDataUrl } from "../lib/speech";
import { Drawer } from "./Drawer";

interface Props {
  sessionID?: string;
  onClose(): void;
}

interface ModelOption {
  providerID: string;
  id: string;
  name: string;
}

interface Catalog {
  speech?: ModelOption[];
  transcription?: ModelOption[];
}

function modelKey(model: ModelOption): string {
  return `${model.providerID}/${model.id}`;
}

function findModel(options: ModelOption[], key: string): ModelOption | undefined {
  return options.find((option) => modelKey(option) === key);
}

/**
 * Speech and transcription (OpenCode 2.6.0): read replies aloud through the
 * daemon's speech model and dictate in a browser page. Only model ids and
 * generated audio cross this bridge; the daemon keeps the provider keys.
 */
export function SpeechDrawer({ sessionID, onClose }: Props) {
  const [catalog, setCatalog] = useState<{ speech: ModelOption[]; transcription: ModelOption[] }>({
    speech: [],
    transcription: [],
  });
  const [loaded, setLoaded] = useState(false);
  const [speechModel, setSpeechModel] = useState("");
  const [transcriptionModel, setTranscriptionModel] = useState("");
  const [text, setText] = useState("");
  const [voice, setVoice] = useState("");
  const [audioSrc, setAudioSrc] = useState<string | undefined>(undefined);
  const [audioKey, setAudioKey] = useState(0);
  const [speakBusy, setSpeakBusy] = useState(false);
  const [dictateBusy, setDictateBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useState<string | undefined>(undefined);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await rpc.call<Catalog>("speech.catalog", {});
      const speech = Array.isArray(res?.speech) ? res.speech : [];
      const transcription = Array.isArray(res?.transcription) ? res.transcription : [];
      setCatalog({ speech, transcription });
      setSpeechModel((current) => {
        if (current && findModel(speech, current)) return current;
        return speech[0] ? modelKey(speech[0]) : "";
      });
      setTranscriptionModel((current) => {
        if (current && findModel(transcription, current)) return current;
        return transcription[0] ? modelKey(transcription[0]) : "";
      });
      setError(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const speak = async (useLastReply: boolean): Promise<void> => {
    if (speakBusy) return;
    const cleanText = text.trim();
    if (!useLastReply && !cleanText) {
      setError("Type some text to read aloud, or use Read last reply.");
      return;
    }
    if (useLastReply && !sessionID) {
      setError("Select a session first.");
      return;
    }
    const model = findModel(catalog.speech, speechModel);
    if (!model) {
      setError("No speech model is available on this daemon.");
      return;
    }
    setSpeakBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const res = await rpc.call<{ audio: string; mime: string }>("speech.speak", {
        ...(useLastReply ? { sessionID } : { text: cleanText }),
        model: { providerID: model.providerID, id: model.id },
        ...(voice.trim() ? { voice: voice.trim() } : {}),
      });
      setAudioSrc(audioDataUrl(res.mime, res.audio));
      setAudioKey((key) => key + 1);
      setNote(useLastReply ? "Playing the last reply." : "Audio ready.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSpeakBusy(false);
    }
  };

  const dictate = async (): Promise<void> => {
    if (dictateBusy) return;
    const model = findModel(catalog.transcription, transcriptionModel);
    if (!model) {
      setError("No transcription model is available on this daemon.");
      return;
    }
    setDictateBusy(true);
    setError(undefined);
    setNote(undefined);
    try {
      const res = (await rpc.call("speech.dictate", {
        model: { providerID: model.providerID, id: model.id },
      })) as { kind?: string; reason?: string } | undefined;
      if (res?.kind === "unavailable") {
        setError(res.reason ?? "The dictation page could not be opened.");
      } else {
        setNote(
          "Recording opened in your browser. Finished text will be staged in the composer as a draft.",
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDictateBusy(false);
    }
  };

  const noModels = loaded && catalog.speech.length === 0 && catalog.transcription.length === 0;

  return (
    <Drawer title="Speech" onClose={onClose}>
      <div className="usage-hint">
        Read text aloud with a speech model, or dictate into the composer with a transcription
        model. These need OpenCode 2.6.0 or newer and a provider that offers a speech or
        transcription model.
      </div>
      {noModels && (
        <div className="usage-hint">
          This daemon reports no speech or transcription models. Add or enable one on your
          provider, then reload configuration.
        </div>
      )}
      {error && <div className="shell-error">{error}</div>}
      {note && <div className="usage-hint">{note}</div>}

      <div className="settings-title">Read aloud</div>
      <div className="settings-grid">
        <label className="settings-field">
          <span className="settings-label">speech model</span>
          <select
            className="search"
            value={speechModel}
            onChange={(e) => setSpeechModel(e.target.value)}
          >
            {catalog.speech.length === 0 && <option value="">no speech model</option>}
            {catalog.speech.map((model) => (
              <option key={modelKey(model)} value={modelKey(model)}>
                {model.name} ({model.providerID})
              </option>
            ))}
          </select>
        </label>
        <label className="settings-field">
          <span className="settings-label">voice</span>
          <input
            className="search"
            placeholder="default voice"
            value={voice}
            onChange={(e) => setVoice(e.target.value)}
          />
        </label>
      </div>
      <textarea
        className="search"
        rows={3}
        placeholder="Text to speak aloud"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="settings-actions">
        <button
          type="button"
          className="chip primary"
          disabled={speakBusy || catalog.speech.length === 0 || !speechModel || !text.trim()}
          onClick={() => void speak(false)}
        >
          {speakBusy ? "speaking..." : "speak text"}
        </button>
        <button
          type="button"
          className="chip"
          disabled={speakBusy || catalog.speech.length === 0 || !speechModel || !sessionID}
          onClick={() => void speak(true)}
        >
          read last reply
        </button>
      </div>
      {audioSrc && (
        <audio
          key={audioKey}
          controls
          autoPlay
          src={audioSrc}
          onError={() => setError("The generated audio could not be played in this panel.")}
        />
      )}

      <div className="settings-title">Dictate</div>
      <div className="usage-hint">
        Dictation opens a microphone page served by the companion server in your browser; finished
        text lands in the composer as an editable draft.
      </div>
      <div className="settings-grid">
        <label className="settings-field">
          <span className="settings-label">transcription model</span>
          <select
            className="search"
            value={transcriptionModel}
            disabled={catalog.transcription.length === 0}
            onChange={(e) => setTranscriptionModel(e.target.value)}
          >
            {catalog.transcription.length === 0 && <option value="">no transcription model</option>}
            {catalog.transcription.map((model) => (
              <option key={modelKey(model)} value={modelKey(model)}>
                {model.name} ({model.providerID})
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="settings-actions">
        <button
          type="button"
          className="chip primary"
          disabled={dictateBusy || catalog.transcription.length === 0 || !transcriptionModel}
          onClick={() => void dictate()}
        >
          {dictateBusy ? "opening..." : "open dictation page"}
        </button>
      </div>
    </Drawer>
  );
}
