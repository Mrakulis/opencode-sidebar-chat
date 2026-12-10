/**
 * Screenshot harness for the composer row.
 *
 * Renders the real `Composer` (and the real stylesheet, tokens and all) into a
 * page of a chosen width, so layout questions are answered by pixels instead
 * of by reading cascade order. Dev-only: nothing here ships, and the bundle it
 * produces (`out.js`) is written next to this file.
 *
 * Width and busy state come from the query string:
 *   index.html?w=626&busy=1&theme=dark
 */
import { useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Composer } from "../../webview-src/components/Composer";
import { Drawer } from "../../webview-src/components/Drawer";
import { Feed } from "../../webview-src/components/Feed";
import { StatusStrip } from "../../webview-src/components/StatusStrip";
import { ThemesDrawer } from "../../webview-src/components/ThemesDrawer";
import type { ChatWidth } from "../../src/protocol";
import "../../webview-src/styles.css";

const params = new URLSearchParams(location.search);
const width = Number(params.get("w") ?? 626);
const busy = params.get("busy") !== "0";
const theme = params.get("theme") ?? "dark";
document.documentElement.dataset.theme = theme;

/**
 * Candidate layouts for the composer row, injected at runtime so an option can
 * be seen before any of it is written into styles.css. `a` is what ships today.
 */
const VARIANT_CSS: Record<string, string> = {
  // Current: with no switch the reading follows the pickers.
  a: "",
  // Always anchored at the right, with a hairline so it reads as a status zone.
  b: `@media (min-width: 541px) {
    .composer-selectors:not(:has(.composer-delivery)) {
      grid-template-columns: minmax(0, max-content) auto max-content;
      justify-content: normal;
      column-gap: normal;
    }
    .composer-selectors:not(:has(.composer-delivery)) > .composer-actions-right {
      justify-self: end;
    }
    .composer-selectors > .composer-actions-right {
      padding-left: var(--oc2-space-3);
      border-left: 1px solid var(--oc2-border);
    }
  }`,
  // Spread: the pickers and the reading distribute across the whole row.
  c: `@media (min-width: 541px) {
    .composer-selectors,
    .composer-selectors:not(:has(.composer-delivery)) {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--oc2-space-3);
    }
    .composer-primary-selectors,
    .composer-center-selectors {
      flex: 0 0 auto;
      overflow: visible;
    }
    .composer-selectors > .composer-actions-right {
      flex: 0 0 auto;
      justify-self: auto;
      margin: 0;
      width: auto;
    }
  }`,
  // Even strip: the two picker groups stop being boxes, so their four controls
  // become flex items of the row and distribute with equal gaps.
  d: `@media (min-width: 541px) {
    .composer-primary-selectors,
    .composer-center-selectors {
      display: contents;
    }
    .composer-selectors,
    .composer-selectors:not(:has(.composer-delivery)) {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--oc2-space-4);
    }
    .composer-selectors > .composer-actions-right {
      flex: 0 0 auto;
      justify-self: auto;
      margin: 0;
      width: auto;
    }
  }`,
};
const variant = params.get("variant") ?? "a";
const candidate = VARIANT_CSS[variant];
if (candidate) {
  const style = document.createElement("style");
  style.textContent = candidate;
  document.head.appendChild(style);
}

const MODEL = {
  id: "deepseek-v4.1-flash",
  providerID: "opencode",
  name: "DeepSeek V4.1 Flash 1017",
  context: 128000,
  // The real row shows "default": `activeReasoningLevel` falls back to the
  // first variant, and a "max" entry would win the candidate preference and
  // make every screenshot narrower than the row actually is.
  variants: [{ id: "default" }],
};

/** A model list the size of a real gateway: 60 across four providers, so the
 *  drawer is exercised with the volume that broke the picker layout. */
const MANY_MODELS = Array.from({ length: 60 }, (_, i) => ({
  id: `model-${i + 1}`,
  providerID: ["opencode", "opencode-go", "anthropic", "openai"][i % 4]!,
  name: `Model ${i + 1} ${["Flash", "Pro", "Mini", "Lite"][i % 4]}`,
  context: 128000,
  variants: [],
}));

const noop = (): void => undefined;
const asyncNoop = async (): Promise<void> => undefined;

/** A transcript big enough to scroll, with tall turns like a real one. */
function seedMessages(count: number) {
  const messages: Array<Record<string, unknown>> = [];
  for (let i = 0; i < count; i++) {
    messages.push({
      id: `msg_user_${i}`,
      type: "user",
      text: `Prompt number ${i}`,
      time: { created: 1000 + i * 10 },
    });
    messages.push({
      id: `msg_asst_${i}`,
      type: "assistant",
      content: [
        {
          type: "text",
          text: Array.from(
            { length: 6 },
            (_, n) => `Answer ${i}, line ${n + 1} of a tall reply.`,
          ).join("\n\n"),
        },
      ],
      time: { created: 1005 + i * 10 },
    });
  }
  return messages;
}

/**
 * The send path, isolated: a scrolled feed, then a prompt lands while the
 * composer below it also changes height (a cleared draft gives the feed more
 * room, which is what a real send does).
 */
function FeedStage() {
  const [messages, setMessages] = useState<Array<Record<string, unknown>>>(() => seedMessages(8));
  const [busy, setBusy] = useState(false);
  const [feedHeight, setFeedHeight] = useState(520);
  const shrink = params.get("shrink") === "1";
  // A reader who scrolled back to re-read something, then typed and sent.
  const scrollUp = Number(params.get("scrollUp") ?? 0);
  // A send that also rewrites the transcript above the viewport: the server's
  // refetch can return fewer messages than are on screen (a compaction
  // checkpoint, a windowed response, a resolved card moving to its anchor).
  const drop = Number(params.get("drop") ?? 0);

  useEffect(() => {
    if (!scrollUp) return;
    const back = setTimeout(() => {
      const el = document.querySelector(".feed-scroll") as HTMLDivElement | null;
      if (el) el.scrollTop = Math.max(0, el.scrollTop - scrollUp);
    }, 700);
    return () => clearTimeout(back);
  }, [scrollUp]);

  useEffect(() => {
    const send = setTimeout(() => {
      setMessages((prev) => {
        const kept = drop > 0 ? prev.slice(drop) : prev;
        return [
          ...kept,
          {
            id: "msg_new",
            type: "user",
            text: Array.from(
              { length: 5 },
              (_, n) => `A freshly sent prompt, line ${n + 1}, about as tall as a real one.`,
            ).join("\n"),
            time: { created: Date.now() },
          },
        ];
      });
      setBusy(true);
      if (shrink) setFeedHeight((h) => h + 140);
    }, 1200);
    return () => clearTimeout(send);
  }, [shrink, drop]);

  useLayoutEffect(() => {
    // Timeline: what the scroller did, frame by frame, so a shortfall can be
    // attributed to a moment instead of guessed from one final reading.
    const samples: string[] = [];
    const started = performance.now();
    // Headless virtual time can starve rAF, and the feed's follow correction
    // runs in one. Count the frames so a reading is never trusted on a page
    // that never got any.
    let frames = 0;
    const tick = (): void => {
      frames++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const timer = setInterval(() => {
      const el = document.querySelector(".feed-scroll") as HTMLDivElement | null;
      if (!el) return;
      const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
      const t = Math.round(performance.now() - started);
      const line = `${t}ms top=${Math.round(el.scrollTop)} dist=${Math.round(dist)} max=${Math.round(el.scrollHeight - el.clientHeight)}`;
      // Only record changes, so the last 14 entries span the interesting part.
      if (
        samples[samples.length - 1]?.slice(samples[samples.length - 1]!.indexOf(" top=")) !==
        line.slice(line.indexOf(" top="))
      ) {
        samples.push(line);
      }
    }, 50);
    const readTopVisible = (): string => {
      const feedBox = document.querySelector(".feed-scroll");
      if (!feedBox) return "none";
      const box = feedBox.getBoundingClientRect();
      const node = [...document.querySelectorAll<HTMLElement>(".msg")].find(
        (n) => n.getBoundingClientRect().bottom > box.top + 4,
      );
      return node
        ? `${node.getAttribute("data-message-id") ?? node.className} @${Math.round(node.getBoundingClientRect().top - box.top)}px`
        : "none";
    };
    // The reading to compare against: taken after the scroll-up, before send.
    let beforeSend = "n/a";
    const beforeTimer = setTimeout(() => {
      beforeSend = readTopVisible();
    }, 1100);

    const timer2 = setTimeout(() => {
      clearInterval(timer);
      const el = document.querySelector(".feed-scroll");
      if (!el) return;
      const probe = document.createElement("pre");
      probe.id = "probe";
      probe.style.cssText =
        "position:fixed;left:0;right:0;bottom:0;margin:0;padding:6px 10px;background:#101a2b;color:#9ec7ff;font:11px monospace;z-index:9999";
      const last = document.querySelector(".feed-content > :last-child");
      const rect = last ? last.getBoundingClientRect() : undefined;
      const feedRect = el.getBoundingClientRect();
      // What the reader is actually looking at: the first message whose bottom
      // edge is still inside the viewport. Comparing this before/after is the
      // only honest test of "kept my place".
      const topVisible = readTopVisible();
      probe.textContent = [
        `scrollTop=${Math.round(el.scrollTop)} scrollHeight=${el.scrollHeight} clientHeight=${el.clientHeight}`,
        `distance=${Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)}`,
        `topVisible before-send=${beforeSend}`,
        `topVisible after-send=${topVisible}`,
        rect
          ? `last child: top=${Math.round(rect.top)} bottom=${Math.round(rect.bottom)} feedBottom=${Math.round(feedRect.bottom)} visible=${rect.top < feedRect.bottom}`
          : "last child: none",
        ...samples.slice(-14),
        `raf frames: ${frames}`,
      ].join("\n");
      document.body.appendChild(probe);
    }, 2600);
    return () => {
      clearInterval(timer);
      clearTimeout(timer2);
      clearTimeout(beforeTimer);
    };
  }, []);

  return (
    <div className="app" style={{ height: feedHeight + 160 }}>
      <main className="feed" style={{ height: feedHeight }}>
        <Feed
          messages={messages as never}
          sessionID="ses_harness"
          busy={busy}
          showReasoning="collapsed"
          shellToolCards="latest"
          editToolCards="latest"
          fullShellOutput={false}
          messageStats
        />
      </main>
    </div>
  );
}

/**
 * Open one section of the session drawer, so the drawer can be shot without a
 * click. Dev-only, like the rest of this harness.
 */
function useSheet(name: string | null): void {
  useEffect(() => {
    if (!name) return;
    const timer = setTimeout(() => {
      const chip =
        name === "agent"
          ? document.querySelector<HTMLButtonElement>(".composer-chip")
          : document.querySelector<HTMLButtonElement>(".composer-chip-model");
      chip?.click();
      if (name !== "agent" && name !== "model") {
        setTimeout(() => {
          const tab = [...document.querySelectorAll<HTMLButtonElement>(".sheet-tab")].find((b) =>
            b.textContent?.toLowerCase().startsWith(name),
          );
          tab?.click();
        }, 120);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [name]);
}

function Stage() {
  useSheet(params.get("sheet"));
  if (params.get("feed") === "1") {
    return <FeedStage />;
  }
  if (params.get("drawer") === "1") {
    return (
      <Drawer title="Providers" onClose={noop}>
        <div className="drawer-empty">A drawer rendered on its own.</div>
      </Drawer>
    );
  }
  if (params.get("themes") === "1") {
    return (
      <ThemesDrawer
        theme={params.get("theme") ?? "dark"}
        reasoning="collapsed"
        chatWidth={(params.get("chatWidth") ?? "wide") as ChatWidth}
        onSelectTheme={noop}
        onSelectReasoning={noop}
        onSelectChatWidth={noop}
        onClose={noop}
      />
    );
  }
  // The composer sits at the bottom of a real panel, so anything it opens
  // upwards has to be shot from the bottom too, or the popover leaves the frame.
  const stacked = params.get("stack") === "1";
  return (
    <div
      className="stage"
      style={{
        width,
        ...(stacked
          ? {
              minHeight: "100vh",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }
          : {}),
      }}
    >
      {/* A stand-in for the app header, which sits at z-index 20 above the
          composer's stacking context. Anything the composer renders as an
          overlay has to prove it covers this, not just that it exists. */}
      {params.get("stack") === "1" && (
        <div className="header">
          <div className="header-main">
            <span className="title">
              <span className="title-text">Project UI improvement analysis</span>
            </span>
          </div>
          <div className="header-meta">
            <span className="ws-chip">
              <span className="ws-chip-text">Demo Project</span>
            </span>
          </div>
        </div>
      )}
      <Composer
        disabled={false}
        busy={busy}
        sendKey="enter"
        catalogTick={0}
        onSend={asyncNoop}
        onInboxEditSubmit={async () => ({ ok: true })}
        onInboxEditCancel={noop}
        onSendNext={asyncNoop}
        onSendCommand={asyncNoop}
        onSendSkill={asyncNoop}
        onStop={noop}
        agents={[{ id: "build", name: "Build" }]}
        connected
        activeAgent="build"
        agentName="Build"
        models={params.get("many") === "1" ? MANY_MODELS : [MODEL]}
        hidden={[]}
        favorites={[]}
        defaultKey="opencode/deepseek-v4.1-flash"
        recents={["opencode/deepseek-v4.1-flash"]}
        activeModel={{ id: MODEL.id, providerID: MODEL.providerID }}
        onPickModel={asyncNoop}
        onPickVariant={asyncNoop}
        onPickAgent={asyncNoop}
        onToggleFavorite={noop}
        onOpenManager={noop}
        permissionMode="autoAllow"
        onPickPermissionMode={noop}
        directory="D:/projects/demo-project"
        status={
          <StatusStrip
            connected
            busy={busy}
            ctxPct={77}
            ctxLimit={128000}
            model="opencode/deepseek-v4.1-flash"
            tokens={{
              input: 12000,
              output: 8000,
              reasoning: 2000,
              cache: { read: 34000, write: 4000 },
            }}
            onOpenUsage={noop}
          />
        }
      />
    </div>
  );
}

const host = document.getElementById("root");

// `?debug=1` prints the measurements the eye cannot take. Rendered by a layout
// effect so the numbers are in the DOM before the screenshot is taken.
function Debug() {
  const [lines, setLines] = useState<string[]>([]);
  useLayoutEffect(() => {
    const rect = (sel: string): string => {
      const el = document.querySelector(sel);
      if (!el) return `${sel}: (missing)`;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return `${sel}: x=${Math.round(r.x)} w=${Math.round(r.width)} h=${Math.round(r.height)} js=${cs.justifySelf} jc=${cs.justifyContent} width=${cs.width} margin=${cs.margin}`;
    };
    setLines([
      `innerWidth=${window.innerWidth}`,
      rect(".composer-selectors"),
      rect(".composer-primary-selectors"),
      rect(".composer-center-selectors"),
      rect(".composer-actions-right"),
      rect(".composer-delivery"),
      rect(".session-context"),
    ]);
  }, []);
  return <pre id="debug">{lines.join("\n")}</pre>;
}

if (host) {
  createRoot(host).render(
    <>
      <Stage />
      {params.get("debug") === "1" && <Debug />}
    </>,
  );
}
