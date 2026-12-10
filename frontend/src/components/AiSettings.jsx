import { useEffect, useRef, useState } from "react";
import { checkGeminiKey } from "../api";
import { AI_STUDIO_KEY_URL, getUsage, looksLikeGeminiKey, maskKey, resetUsage } from "../geminiKey";

/**
 * Dialog where the user connects their own Gemini API key from Google AI Studio.
 * The key is tested against Google before it is saved in this browser.
 * Mounted only while open, so every opening starts with fresh state.
 */
export default function AiSettings({ currentKey, onSave, onClose }) {
  const [draft, setDraft] = useState("");
  const [show, setShow] = useState(false);
  const [status, setStatus] = useState(null); // { tone, text }
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState(getUsage);
  const inputRef = useRef(null);

  useEffect(() => {
    if (inputRef.current) inputRef.current.focus();
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function testAndSave(e) {
    e.preventDefault();
    const key = draft.trim();
    if (!looksLikeGeminiKey(key)) {
      setStatus({ tone: "danger", text: "That does not look like a Gemini API key. Copy the whole key from Google AI Studio (it starts with \"AIza\")." });
      return;
    }
    setBusy(true);
    setStatus({ tone: "info", text: "Checking the key with Google…" });
    try {
      const res = await checkGeminiKey(key);
      if (!res.ok) {
        setStatus({ tone: "danger", text: `Google rejected this key: ${res.reason || "unknown reason"}.` });
        return;
      }
      onSave(key);
      setDraft("");
      setStatus({
        tone: "success",
        text: `Key works and is saved in this browser.${res.preferredModel ? ` Questions will use ${res.preferredModel}.` : ""}`,
      });
    } catch (err) {
      setStatus({ tone: "danger", text: err.message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="ai-settings-title">
        <div className="modal-head">
          <div>
            <h2 id="ai-settings-title">AI settings</h2>
            <p>Connect your own Google Gemini API key to generate questions from the student's code.</p>
          </div>
          <button type="button" className="modal-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>

        <ol className="steps">
          <li>
            Open Google AI Studio and sign in with any Google account.{" "}
            <a className="btn btn-sm studio-btn" href={AI_STUDIO_KEY_URL} target="_blank" rel="noreferrer">
              Get a free API key ↗
            </a>
          </li>
          <li>
            Click <strong>Create API key</strong> and copy it.
          </li>
          <li>Paste it below and click <strong>Test &amp; save</strong>.</li>
        </ol>

        <form className="key-form" onSubmit={testAndSave}>
          <label htmlFor="gemini-key">Gemini API key</label>
          <div className="key-row">
            <input
              id="gemini-key"
              ref={inputRef}
              type={show ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              placeholder={currentKey ? `Saved: ${maskKey(currentKey)} — paste a new key to replace it` : "AIza…"}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={busy}
            />
            <button type="button" className="btn btn-secondary" onClick={() => setShow((v) => !v)}>
              {show ? "Hide" : "Show"}
            </button>
            <button type="submit" className="btn" disabled={busy || !draft.trim()}>
              {busy ? "Testing…" : "Test & save"}
            </button>
          </div>
        </form>

        {status && <div className={`notice notice-${status.tone}`}>{status.text}</div>}

        <div className="key-status">
          <span className={`dot ${currentKey ? "dot-on" : ""}`} />
          {currentKey ? (
            <>
              Connected with key <span className="mono">{maskKey(currentKey)}</span>
              <button type="button" className="link-btn" onClick={() => onSave("")}>
                Remove key
              </button>
            </>
          ) : (
            "No key connected. You can still copy the prompt into AI Studio by hand."
          )}
        </div>

        <div className="usage-box">
          <div>
            <strong>Used from this browser:</strong> {usage.requests} request{usage.requests === 1 ? "" : "s"}, {usage.questions} questions,{" "}
            {(usage.promptTokens + usage.outputTokens).toLocaleString()} tokens ({usage.promptTokens.toLocaleString()} in /{" "}
            {usage.outputTokens.toLocaleString()} out)
          </div>
          <button type="button" className="link-btn" onClick={() => setUsage(resetUsage())}>
            Reset
          </button>
        </div>

        <p className="fine-print">
          The key is kept only in this browser and sent to the analyzer backend with each request; the backend does not save it. Free-tier keys have
          per-minute and per-day limits, and Google may use free-tier prompts to improve its products, so avoid this for code that must stay private.
        </p>
      </div>
    </div>
  );
}
