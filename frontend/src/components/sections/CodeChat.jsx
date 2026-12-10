import { useEffect, useRef, useState } from "react";
import { Badge, Card, Section } from "../ui";
import { explainRepoChatStream, fetchRepoChat, sendRepoChat } from "../../api";

const FACULTY_PROMPTS = [
  "Explain the end-to-end flow of this project in simple steps.",
  "Where is user input validated before saving or processing?",
  "Where are errors handled or potentially swallowed?",
  "How is automated testing organized in this repository?",
];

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

function renderInline(text) {
  const chunks = String(text || "").split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g);
  return chunks.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={i} className="inline-code">{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={i}>{part.slice(1, -1)}</em>;
    }
    return <span key={i}>{part}</span>;
  });
}

function FormattedChatBody({ text, streaming = false }) {
  const cleanText = streaming ? sanitizeStreamingMarkdown(text) : String(text || "");
  const lines = cleanText.split(/\r?\n/);
  return (
    <div className="chat-formatted">
      {lines.map((raw, idx) => {
        if (!raw.trim()) return <div key={idx} className="chat-gap" />;
        const indent = raw.startsWith("  - ");
        if (indent || raw.startsWith("- ")) {
          const item = raw.replace(/^\s*-\s*/, "");
          return (
            <div key={idx} className={`chat-bullet ${indent ? "chat-bullet-nested" : ""}`}>
              <span className="chat-dot" aria-hidden="true">•</span>
              <span>{renderInline(item)}</span>
            </div>
          );
        }
        return <div key={idx}>{renderInline(raw)}</div>;
      })}
    </div>
  );
}

export default function CodeChat({ data, onReanalyze, busy }) {
  const id = data.id;
  const [messages, setMessages] = useState([]);
  const [chunksCount, setChunksCount] = useState(data.chunksIndexed || 0);
  const [hasEmbeddings, setHasEmbeddings] = useState(false);
  const [llmStatus, setLlmStatus] = useState(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [explainingId, setExplainingId] = useState(null);
  const [error, setError] = useState("");
  const [openCitation, setOpenCitation] = useState({});
  const abortRef = useRef(null);
  const threadRef = useRef(null);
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
        // Auto-expand the #1 code snippet of the latest reply if present.
        if (loaded.length) {
          const last = loaded[loaded.length - 1];
          const lastKey = last.id || loaded.length - 1;
          if (last.citations && last.citations.length) {
            setOpenCitation({ [`${lastKey}-0`]: true });
          }
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [id]);

  useEffect(() => () => {
    if (abortRef.current) abortRef.current.abort();
  }, [id]);

  useEffect(() => {
    const el = threadRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  function handleThreadScroll() {
    const el = threadRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
  }

  async function streamAiForMessage({ targetId, messageId, question, citations, modelName }) {
    if (!targetId || !citations || !citations.length) return;
    if (abortRef.current) abortRef.current.abort();

    const ac = new AbortController();
    abortRef.current = ac;
    setExplainingId(targetId);

    const patchById = (updater) =>
      setMessages((prev) => prev.map((m, i) => ((m.id ?? i) === targetId ? updater(m) : m)));

    patchById((m) => ({
      ...m,
      aiExplanation: "",
      aiStreaming: true,
      aiModel: modelName || (llmStatus && llmStatus.selectedModel) || "Ollama",
    }));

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
      if (!streamState.timer) {
        streamState.timer = setTimeout(flushNow, 85);
      }
    };

    try {
      await explainRepoChatStream(id, { question, citations, messageId }, {
        signal: ac.signal,
        onMeta: (meta) => patchById((m) => ({ ...m, aiModel: meta.model || m.aiModel })),
        onToken: (delta) => {
          streamState.text += delta;
          scheduleFlush();
        },
      });
      flushNow();
      patchById((m) => ({ ...m, aiStreaming: false }));
    } catch (err) {
      flushNow();
      if (err.name === "AbortError") {
        patchById((m) => ({ ...m, aiStreaming: false }));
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
    let streamTarget = null;
    try {
      const reply = await sendRepoChat(id, q);
      const uId = `u-${Date.now()}`;
      const aId = reply.messageId || `a-${Date.now() + 1}`;
      const cites = reply.citations || [];
      if (typeof reply.llmAvailable === "boolean") {
        setLlmStatus((cur) => ({
          ...(cur || {}),
          available: reply.llmAvailable,
          selectedModel: reply.selectedAiModel || (cur && cur.selectedModel) || null,
        }));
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
          model: reply.model,
        },
      ]);
      if (cites.length) {
        setOpenCitation((cur) => ({ ...cur, [`${aId}-0`]: true }));
      }
      if (reply.canExplainWithAi && cites.length) {
        streamTarget = { targetId: aId, messageId: reply.messageId, question: q, citations: cites, modelName: reply.selectedAiModel };
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
    if (streamTarget) {
      streamAiForMessage(streamTarget);
    }
  }

  const activeAiModel = llmStatus && llmStatus.available ? llmStatus.selectedModel : null;

  return (
    <Section
      id="sec-chat"
      title="AI Code Chat (offline MiniLM + EmbeddingGemma 2 + Ollama)"
      description="Searches code locally using all-MiniLM-L6-v2 and EmbeddingGemma 2 (q4), shows matching code snippets first, and streams a grounded local AI explanation below."
    >
      <Card
        title="Ask about this repository"
        subtitle={`${chunksCount} code chunk(s) indexed${hasEmbeddings ? " • MiniLM + EmbeddingGemma 2 active" : " • keyword/symbol + EmbeddingGemma 2"}${activeAiModel ? ` • ${activeAiModel}` : ""}`}
        badge={<Badge tone="success">{activeAiModel ? "MiniLM + Gemma 2 + Ollama" : "MiniLM + Gemma 2"}</Badge>}
      >
        {!chunksCount ? (
          <div className="notice notice-info" style={{ marginBottom: 0 }}>
            <span>This analysis was saved before code indexing was added. Re-analyze once to index snippets for instant offline search.</span>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onReanalyze(data.repo.url)}>
              Re-analyze
            </button>
          </div>
        ) : (
          <>
            <div className="chips" style={{ marginBottom: 12 }}>
              {FACULTY_PROMPTS.map((p) => (
                <button key={p} type="button" className="prompt-chip" disabled={sending} onClick={() => ask(p)}>
                  {p}
                </button>
              ))}
            </div>

            {messages.length > 0 && (
              <div className="chat-thread" ref={threadRef} onScroll={handleThreadScroll}>
                {messages.map((m, idx) => (
                  <div key={m.id || idx} className={`chat-msg chat-${m.role}`}>
                    <div className="chat-role">
                      {m.role === "user"
                        ? "Faculty"
                        : m.model
                          ? `Assistant (${m.model})`
                          : `Code Search${m.retrievalMode ? ` • ${m.retrievalMode}` : ""}`}
                    </div>
                    <div className="chat-body">
                      <FormattedChatBody text={m.content} />
                    </div>

                    {m.citations && m.citations.length > 0 && (
                      <div className="chat-citations">
                        <div className="kpi-label" style={{ marginBottom: 4 }}>
                          Referenced code ({m.citations.length})
                        </div>
                        <div className="chips">
                          {m.citations.map((c, ci) => {
                            const key = `${m.id || idx}-${ci}`;
                            const active = Boolean(openCitation[key]);
                            return (
                              <button
                                key={key}
                                type="button"
                                className={`prompt-chip mono ${active ? "prompt-chip-active" : ""}`}
                                onClick={() => setOpenCitation((prev) => ({ ...prev, [key]: !prev[key] }))}
                              >
                                {c.file}:{c.startLine}-{c.endLine}
                                {c.symbol ? ` (${c.symbol})` : ""}
                              </button>
                            );
                          })}
                        </div>
                        {m.citations.map((c, ci) => {
                          const key = `${m.id || idx}-${ci}`;
                          if (!openCitation[key]) return null;
                          return (
                            <pre key={`code-${key}`} className="code-preview" style={{ marginTop: 8 }}>
                              {`// ${c.file}:${c.startLine}-${c.endLine}\n${c.code}`}
                            </pre>
                          );
                        })}
                      </div>
                    )}

                    {m.aiExplanation !== undefined && (
                      <div className="chat-ai-box">
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 4 }}>
                          <div className="chat-role" style={{ marginBottom: 0, display: "flex", alignItems: "center", gap: 6 }}>
                            <span>AI Explanation ({m.aiModel || "Ollama"})</span>
                            {m.aiStreaming && <span className="chat-live-pill">Writing</span>}
                          </div>
                          {explainingId === (m.id ?? idx) && (
                            <button type="button" className="link-btn" onClick={() => abortRef.current && abortRef.current.abort()}>
                              Stop AI
                            </button>
                          )}
                        </div>
                        <div className="chat-body">
                          {m.aiExplanation ? (
                            <FormattedChatBody text={m.aiExplanation} streaming={Boolean(m.aiStreaming)} />
                          ) : (
                            <span className="chat-status">Generating explanation...</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {error && <div className="notice notice-danger" style={{ marginTop: 10 }}>{error}</div>}

            <form
              className="chat-form"
              onSubmit={(e) => {
                e.preventDefault();
                ask();
              }}
            >
              <input
                type="text"
                placeholder="Ask where features, validation, error handling, APIs, or tests are implemented..."
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={sending}
              />
              <button type="submit" className="btn" disabled={sending || !input.trim()}>
                {sending ? "Searching..." : "Ask"}
              </button>
            </form>
          </>
        )}
      </Card>
    </Section>
  );
}
