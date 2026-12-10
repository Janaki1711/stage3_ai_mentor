import { useEffect, useRef, useState } from "react";
import { Badge, Card, Section } from "../ui";
import { clearRepoChat, explainRepoChatStream, fetchLlmStatus, fetchRepoChat, sendRepoChat } from "../../api";

// Viva-style starting points: structure, key functions, database and features.
const SUGGESTED_PROMPTS = [
  "Explain the end-to-end flow of this project.",
  "Which file starts the application and what does it set up?",
  "Which tables does the project use and where are they written?",
  "Where is user input validated?",
  "Where are errors handled or swallowed?",
];
const MODEL_KEY = "gca.chatModel";
const AUTO_AI_KEY = "gca.chatAutoAi";

function readPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}
function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode): keep the in-memory value
  }
}

function sanitizeStreamingMarkdown(text) {
  let out = String(text || "");
  const boldCount = (out.match(/\*\*/g) || []).length;
  if (boldCount % 2 === 1) {
    const lastOpen = out.lastIndexOf("**");
    if (lastOpen !== -1) out = `${out.slice(0, lastOpen)}${out.slice(lastOpen + 2)}`;
  }
  const tickCount = (out.match(/`/g) || []).length;
  if (tickCount % 2 === 1) {
    const lastTick = out.lastIndexOf("`");
    if (lastTick !== -1) out = `${out.slice(0, lastTick)}${out.slice(lastTick + 1)}`;
  }
  return out;
}

function renderInline(text, unknown) {
  const chunks = String(text || "").split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  return chunks.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={i}>{renderInline(part.slice(2, -2), unknown)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      const name = part.slice(1, -1);
      const bad = unknown && unknown.has(name.replace(/\(.*\)$/, ""));
      return (
        <code key={i} className={`inline-code ${bad ? "chat-unknown" : ""}`} title={bad ? "Not found anywhere in this repository" : undefined}>
          {name}
        </code>
      );
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={i}>{part.slice(1, -1)}</em>;
    }
    return <span key={i}>{part}</span>;
  });
}

function FormattedChatBody({ text, streaming = false, unknownNames }) {
  const cleanText = streaming ? sanitizeStreamingMarkdown(text) : String(text || "");
  const unknown = unknownNames && unknownNames.length ? new Set(unknownNames) : null;
  const lines = cleanText.split(/\r?\n/);
  return (
    <div className="chat-formatted">
      {lines.map((raw, idx) => {
        if (!raw.trim()) return <div key={idx} className="chat-gap" />;
        const indent = /^\s{2,}[-*]\s/.test(raw);
        if (indent || /^\s*[-*]\s/.test(raw)) {
          const item = raw.replace(/^\s*[-*]\s*/, "");
          return (
            <div key={idx} className={`chat-bullet ${indent ? "chat-bullet-nested" : ""}`}>
              <span className="chat-dot" aria-hidden="true">•</span>
              <span>{renderInline(item, unknown)}</span>
            </div>
          );
        }
        const numbered = raw.match(/^\s*(\d+)\.\s+(.*)$/);
        if (numbered) {
          return (
            <div key={idx} className="chat-bullet">
              <span className="chat-dot" aria-hidden="true">{numbered[1]}.</span>
              <span>{renderInline(numbered[2], unknown)}</span>
            </div>
          );
        }
        return <div key={idx}>{renderInline(raw, unknown)}</div>;
      })}
    </div>
  );
}

/** Previous turns (question + local AI answer) so follow-ups like "where is it called?" make sense. */
function historyFrom(messages) {
  const turns = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const next = messages[i + 1];
    turns.push({ question: m.content, answer: next && next.role === "assistant" ? next.aiExplanation || "" : "" });
  }
  return turns.slice(-3);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export default function CodeChat({ data, onReanalyze, busy }) {
  const id = data.id;
  const [messages, setMessages] = useState([]);
  const [chunksCount, setChunksCount] = useState(data.chunksIndexed || 0);
  const [hasEmbeddings, setHasEmbeddings] = useState(false);
  const [llmStatus, setLlmStatus] = useState(null);
  const [model, setModel] = useState(() => readPref(MODEL_KEY, ""));
  const [autoAi, setAutoAi] = useState(() => readPref(AUTO_AI_KEY, "1") === "1");
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [explainingId, setExplainingId] = useState(null);
  const [error, setError] = useState("");
  const [openCitation, setOpenCitation] = useState({});
  const [copied, setCopied] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const abortRef = useRef(null);
  const threadRef = useRef(null);
  const inputRef = useRef(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    let active = true;
    if (!id) return undefined;
    fetchRepoChat(id)
      .then((res) => {
        if (!active) return;
        const loaded = res.messages || [];
        setMessages(loaded);
        setChunksCount(res.chunksCount || 0);
        setHasEmbeddings(Boolean(res.hasEmbeddings));
        setLlmStatus(res.llmStatus || null);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [id]);

  useEffect(
    () => () => {
      if (abortRef.current) abortRef.current.abort();
    },
    [id]
  );

  useEffect(() => {
    const el = threadRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const installed = (llmStatus && llmStatus.models ? llmStatus.models : []).filter((m) => !/embed|minilm|bge/i.test(m));
  const llmReady = Boolean(llmStatus && llmStatus.available);
  // The picked model when it is still installed, otherwise the server's default choice.
  const activeModel = llmReady ? (model && installed.includes(model) ? model : llmStatus.selectedModel) : null;

  function handleThreadScroll() {
    const el = threadRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  }

  function chooseModel(next) {
    setModel(next);
    writePref(MODEL_KEY, next);
  }

  async function recheckOllama() {
    setError("");
    try {
      setLlmStatus(await fetchLlmStatus());
    } catch (err) {
      setError(err.message);
    }
  }

  async function streamAiForMessage({ targetId, messageId, question, citations, notes, history }) {
    if (!targetId || !citations || !citations.length) return;
    if (abortRef.current) abortRef.current.abort();

    const ac = new AbortController();
    abortRef.current = ac;
    setExplainingId(targetId);

    const patchById = (updater) => setMessages((prev) => prev.map((m, i) => ((m.id ?? i) === targetId ? updater(m) : m)));
    const started = Date.now();
    patchById((m) => ({ ...m, aiExplanation: "", aiStreaming: true, aiModel: activeModel || "Ollama", unknownNames: [], aiSeconds: null }));

    const streamState = { text: "", timer: null };
    const flushNow = () => {
      if (streamState.timer) {
        clearTimeout(streamState.timer);
        streamState.timer = null;
      }
      const snapshot = streamState.text;
      patchById((m) => (m.aiExplanation === snapshot ? m : { ...m, aiExplanation: snapshot }));
    };
    const scheduleFlush = () => {
      if (!streamState.timer) streamState.timer = setTimeout(flushNow, 85);
    };

    try {
      const done = await explainRepoChatStream(
        id,
        { question, citations, messageId, history, notes, model: activeModel },
        {
          signal: ac.signal,
          onMeta: (meta) => patchById((m) => ({ ...m, aiModel: meta.model || m.aiModel })),
          onToken: (delta) => {
            streamState.text += delta;
            scheduleFlush();
          },
        }
      );
      flushNow();
      patchById((m) => ({
        ...m,
        aiStreaming: false,
        aiSeconds: Math.round((Date.now() - started) / 100) / 10,
        unknownNames: (done && done.unknownNames) || [],
      }));
    } catch (err) {
      flushNow();
      if (err.name === "AbortError") {
        patchById((m) => ({ ...m, aiStreaming: false, aiStopped: true }));
      } else {
        setError(err.message);
        patchById((m) => (m.aiExplanation ? { ...m, aiStreaming: false } : { ...m, aiExplanation: undefined, aiStreaming: false }));
      }
    } finally {
      if (streamState.timer) clearTimeout(streamState.timer);
      if (abortRef.current === ac) {
        abortRef.current = null;
        setExplainingId(null);
      }
    }
  }

  async function ask(text) {
    const q = String(text || input).trim();
    if (!q || sending || !id) return;
    if (abortRef.current) abortRef.current.abort();
    stickToBottomRef.current = true;
    setSending(true);
    setError("");
    setInput("");
    setConfirmClear(false);
    const history = historyFrom(messages);
    let streamTarget = null;
    try {
      const reply = await sendRepoChat(id, q, history);
      const uId = `u-${Date.now()}`;
      const aId = reply.messageId || `a-${Date.now() + 1}`;
      const cites = reply.citations || [];
      if (typeof reply.llmAvailable === "boolean") {
        setLlmStatus((cur) => ({ ...(cur || {}), available: reply.llmAvailable, selectedModel: reply.selectedAiModel || (cur && cur.selectedModel) || null }));
      }
      setMessages((prev) => [
        ...prev,
        { id: uId, role: "user", content: q, citations: [] },
        {
          id: aId,
          role: "assistant",
          questionText: q,
          content: reply.answer,
          citations: cites,
          retrievalMode: reply.retrievalMode,
          followUpOf: reply.followUpOf || null,
          aiNotes: reply.aiNotes || "",
          history,
          messageId: reply.messageId,
        },
      ]);
      if (reply.canExplainWithAi && cites.length && autoAi) {
        streamTarget = { targetId: aId, messageId: reply.messageId, question: q, citations: cites, notes: reply.aiNotes || "", history };
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
      if (inputRef.current) inputRef.current.focus();
    }
    if (streamTarget) streamAiForMessage(streamTarget);
  }

  function explainAgain(m, idx) {
    const prevUser = messages[idx - 1];
    streamAiForMessage({
      targetId: m.id ?? idx,
      messageId: m.messageId || (typeof m.id === "number" ? m.id : null),
      question: m.questionText || (prevUser && prevUser.content) || "",
      citations: m.citations,
      notes: m.aiNotes || "",
      history: m.history || historyFrom(messages.slice(0, Math.max(0, idx - 1))),
    });
  }

  async function clearChat() {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    if (abortRef.current) abortRef.current.abort();
    try {
      await clearRepoChat(id);
      setMessages([]);
      setOpenCitation({});
      setConfirmClear(false);
    } catch (err) {
      setError(err.message);
    }
  }

  async function copyAnswer(key, m) {
    const parts = [m.aiExplanation ? `AI answer:\n${m.aiExplanation}` : "", m.content ? `Found in the code:\n${m.content.replace(/\*\*/g, "")}` : ""].filter(Boolean);
    const ok = await copyText(parts.join("\n\n"));
    if (ok) {
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? "" : c)), 1500);
    }
  }

  return (
    <Section
      id="sec-chat"
      title="AI Code Chat (runs on this computer)"
      description="Ask questions about this repository. Code search and the AI answer run locally (MiniLM + EmbeddingGemma search, Ollama for the answer); no code leaves this computer. Exact facts — where a function is called, which code writes a table — come from a direct search of the code."
    >
      <Card
        title="Ask about this repository"
        subtitle={`${chunksCount} code chunk(s) indexed${hasEmbeddings ? " · semantic search on" : " · keyword search"}`}
        badge={llmReady ? <Badge tone="success">Local AI ready</Badge> : <Badge tone="warning">Search only (Ollama off)</Badge>}
      >
        {!chunksCount ? (
          <div className="notice notice-info" style={{ marginBottom: 0 }}>
            <span>This analysis was saved before code indexing was added. Re-analyze once to index snippets for local search.</span>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onReanalyze(data.repo.url)}>
              Re-analyze
            </button>
          </div>
        ) : (
          <>
            <div className="chat-toolbar">
              {llmReady ? (
                <>
                  <label className="chat-model">
                    Local model
                    <select value={activeModel || ""} onChange={(e) => chooseModel(e.target.value)} disabled={Boolean(explainingId)}>
                      {installed.map((m) => (
                        <option key={m} value={m}>
                          {m}
                          {/1\.5b|1b\b|0\.5b/i.test(m) ? " — fastest" : /3b|4b/i.test(m) ? " — better, slower" : /7b|8b/i.test(m) ? " — best, slowest" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="chat-toggle" title="Write an AI answer automatically after each search">
                    <input
                      type="checkbox"
                      checked={autoAi}
                      onChange={(e) => {
                        setAutoAi(e.target.checked);
                        writePref(AUTO_AI_KEY, e.target.checked ? "1" : "0");
                      }}
                    />
                    AI answer after each question
                  </label>
                </>
              ) : (
                <span className="chat-offline">
                  Ollama is not running, so only code search works.{" "}
                  {llmStatus && llmStatus.reason ? <span className="chat-offline-reason">{llmStatus.reason}</span> : null}{" "}
                  <button type="button" className="link-btn" onClick={recheckOllama}>
                    Check again
                  </button>
                </span>
              )}
              {messages.length > 0 && (
                <button type="button" className={`link-btn chat-clear ${confirmClear ? "chat-clear-confirm" : ""}`} onClick={clearChat} onBlur={() => setConfirmClear(false)}>
                  {confirmClear ? "Click again to clear the chat" : "Clear chat"}
                </button>
              )}
            </div>

            {messages.length === 0 && (
              <div className="chips" style={{ marginBottom: 12 }}>
                {SUGGESTED_PROMPTS.map((p) => (
                  <button key={p} type="button" className="prompt-chip" disabled={sending} onClick={() => ask(p)}>
                    {p}
                  </button>
                ))}
              </div>
            )}

            {messages.length > 0 && (
              <div className="chat-thread" ref={threadRef} onScroll={handleThreadScroll}>
                {messages.map((m, idx) => {
                  const key = m.id ?? idx;
                  if (m.role === "user") {
                    return (
                      <div key={key} className="chat-msg chat-user">
                        <div className="chat-role">You</div>
                        <div className="chat-body">{m.content}</div>
                      </div>
                    );
                  }
                  const hasAi = m.aiExplanation !== undefined;
                  const unknown = m.unknownNames || [];
                  return (
                    <div key={key} className="chat-msg chat-assistant">
                      {m.followUpOf && <div className="chat-followup">Follow-up of: “{m.followUpOf}”</div>}

                      {hasAi && (
                        <div className="chat-ai-box">
                          <div className="chat-ai-head">
                            <div className="chat-role" style={{ marginBottom: 0 }}>
                              AI answer · {m.aiModel || "Ollama"}
                              {m.aiSeconds ? ` · ${m.aiSeconds}s` : ""}
                            </div>
                            {m.aiStreaming && <span className="chat-live-pill">Writing</span>}
                            <span className="chat-ai-actions">
                              {explainingId === key ? (
                                <button type="button" className="link-btn" onClick={() => abortRef.current && abortRef.current.abort()}>
                                  Stop
                                </button>
                              ) : (
                                llmReady &&
                                m.citations &&
                                m.citations.length > 0 && (
                                  <button type="button" className="link-btn" disabled={Boolean(explainingId)} onClick={() => explainAgain(m, idx)} title={`Write the answer again with ${activeModel}`}>
                                    Regenerate
                                  </button>
                                )
                              )}
                            </span>
                          </div>
                          <div className="chat-body">
                            {m.aiExplanation ? (
                              <FormattedChatBody text={m.aiExplanation} streaming={Boolean(m.aiStreaming)} unknownNames={unknown} />
                            ) : (
                              <span className="chat-status">{m.aiStopped ? "Stopped." : `Reading the code with ${m.aiModel || "the local model"}…`}</span>
                            )}
                          </div>
                          {unknown.length > 0 && (
                            <div className="chat-warn">
                              Not found in this repository: {unknown.map((n) => <code key={n}>{n}</code>)} — the model may have made these up; check the code below.
                            </div>
                          )}
                        </div>
                      )}
                      {!hasAi && llmReady && m.citations && m.citations.length > 0 && (
                        <button type="button" className="btn btn-secondary btn-sm chat-explain-btn" disabled={Boolean(explainingId)} onClick={() => explainAgain(m, idx)}>
                          Write an AI answer ({activeModel})
                        </button>
                      )}

                      <details className="chat-found" open={!hasAi}>
                        <summary>
                          Found in the code
                          {m.retrievalMode ? <span className="chat-mode"> · {m.retrievalMode}</span> : null}
                        </summary>
                        <div className="chat-body">
                          <FormattedChatBody text={m.content} />
                        </div>
                      </details>

                      {m.citations && m.citations.length > 0 && (
                        <div className="chat-citations">
                          <div className="kpi-label" style={{ marginBottom: 4 }}>
                            Code it is based on ({m.citations.length}) — click to open
                          </div>
                          <div className="chips">
                            {m.citations.map((c, ci) => {
                              const ck = `${key}-${ci}`;
                              const active = Boolean(openCitation[ck]);
                              return (
                                <button
                                  key={ck}
                                  type="button"
                                  className={`prompt-chip mono ${active ? "prompt-chip-active" : ""}`}
                                  aria-expanded={active}
                                  onClick={() => setOpenCitation((prev) => ({ ...prev, [ck]: !prev[ck] }))}
                                >
                                  [{ci + 1}] {c.file}:{c.startLine}-{c.endLine}
                                  {c.symbol && !/^[(<]/.test(c.symbol) ? ` (${c.symbol})` : ""}
                                </button>
                              );
                            })}
                          </div>
                          {m.citations.map((c, ci) => {
                            const ck = `${key}-${ci}`;
                            if (!openCitation[ck]) return null;
                            return (
                              <pre key={`code-${ck}`} className="code-preview" style={{ marginTop: 8 }}>
                                {`// [${ci + 1}] ${c.file}:${c.startLine}-${c.endLine}\n${c.code}`}
                              </pre>
                            );
                          })}
                        </div>
                      )}

                      <div className="chat-msg-tools">
                        <button type="button" className="link-btn" onClick={() => copyAnswer(`c${key}`, m)}>
                          {copied === `c${key}` ? "Copied ✓" : "Copy answer"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {error && (
              <div className="notice notice-danger" style={{ marginTop: 10 }}>
                {error}
              </div>
            )}

            <form
              className="chat-form"
              onSubmit={(e) => {
                e.preventDefault();
                ask();
              }}
            >
              <input
                ref={inputRef}
                type="text"
                placeholder={messages.length ? "Ask a follow-up (e.g. “where is it called?”) or a new question…" : "Ask where features, validation, database writes, APIs or tests are implemented…"}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={sending}
              />
              <button type="submit" className="btn" disabled={sending || !input.trim()}>
                {sending ? "Searching…" : "Ask"}
              </button>
            </form>
            {messages.length > 0 && (
              <div className="chips chat-suggest">
                {SUGGESTED_PROMPTS.slice(1, 4).map((p) => (
                  <button key={p} type="button" className="prompt-chip" disabled={sending} onClick={() => ask(p)}>
                    {p}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </Card>
    </Section>
  );
}
