import { useEffect, useState } from "react";
import Ad from './ad.jsx'
import bg from "./assets/bg.jpg";
import NyanCat from './NyanCat' // <NyanCat />
import "./App.css";

const API_BASE = "https://api.ez.truc-bidule.fr";

function getSharedConfig() {
  const params = new URLSearchParams(window.location.search);

  const allSoundsMode = params.get("as") ?? params.get("allSoundsMode");
  const shinyMode = params.get("sh") ?? params.get("shinyMode");
  const friskMode = params.get("fr") ?? params.get("friskMode");
  const signalBeamMode = params.get("sb") ?? params.get("signalBeamMode");

  return {
    allSoundsMode: ["keep", "mute"].includes(allSoundsMode) ? allSoundsMode : "keep",
    shinyMode: ["default", "silence", "custom"].includes(shinyMode) ? shinyMode : "default",
    shinyUrl: params.get("shu") ?? params.get("shinyUrl") ?? "",
    friskMode: ["default", "silence", "custom"].includes(friskMode) ? friskMode : "default",
    friskUrl: params.get("fru") ?? params.get("friskUrl") ?? "",
    signalBeamMode: ["keep", "mute"].includes(signalBeamMode) ? signalBeamMode : "keep"
  };
}

function createConfigUrl(config) {
  const url = new URL(window.location.href);
  const params = new URLSearchParams({
    as: config.allSoundsMode,
    sh: config.shinyMode,
    shu: config.shinyUrl,
    fr: config.friskMode,
    fru: config.friskUrl,
    sb: config.signalBeamMode
  });

  url.search = params.toString();
  return url.toString();
}

function copyTextFallback(text) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();

  if (!copied) {
    throw new Error("Clipboard unavailable");
  }
}

function getYoutubeId(url) {
  try {
    if (!url) {
      return null;
    }

    const parsed = new URL(url);

    if (parsed.hostname === "youtu.be") {
      return parsed.pathname.slice(1);
    }

    if (
      parsed.hostname === "youtube.com" ||
      parsed.hostname === "www.youtube.com" ||
      parsed.hostname === "m.youtube.com"
    ) {
      return parsed.searchParams.get("v");
    }

    return null;
  } catch {
    return null;
  }
}

function YoutubeEmbed({ url }) {
  const id = getYoutubeId(url);

  if (!id) {
    return null;
  }

  return (
    <div className="video-wrapper">
      <iframe
        src={`https://www.youtube-nocookie.com/embed/${id}`}
        title="YouTube video"
        frameBorder="0"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
        allowFullScreen
      />
    </div>
  );
}

function formatDate(date) {
  try {
    return new Date(date).toLocaleString();
  } catch {
    return date;
  }
}

function watchModProgress(generationId, onUpdate) {
  let stopped = false;
  let inFlight = false;

  const poll = async () => {
    if (stopped || inFlight) {
      return;
    }

    inFlight = true;

    try {
      const res = await fetch(
        `${API_BASE}/api/mod-progress/${generationId}`,
        { cache: "no-store" }
      );

      if (!res.ok) {
        return;
      }

      const data = await res.json();

      if (!stopped) {
        onUpdate(data);
      }
    } catch {
    } finally {
      inFlight = false;
    }
  };

  const intervalId = window.setInterval(poll, 500);
  void poll();

  return () => {
    stopped = true;
    window.clearInterval(intervalId);
  };
}

function getYoutubeEntries(log) {
  const entries = [];

  if (log?.shinyUrl) {
    entries.push({
      url: log.shinyUrl,
      title: log.shinyTitle || "Unknown title"
    });
  }

  if (log?.friskUrl) {
    entries.push({
      url: log.friskUrl,
      title: log.friskTitle || "Unknown title"
    });
  }

  return entries;
}

function SoundModeSelector({
  title,
  value,
  onChange,
  url,
  onUrlChange,
  placeholder
}) {
  return (
    <div className="sound-section">
      <h3>{title}</h3>

      <div className="mode-toggle">
        <button
          type="button"
          className={value === "default" ? "active" : ""}
          onClick={() => onChange("default")}
        >
          Default
        </button>

        <button
          type="button"
          className={value === "silence" ? "active" : ""}
          onClick={() => onChange("silence")}
        >
          Silence
        </button>

        <button
          type="button"
          className={value === "custom" ? "active" : ""}
          onClick={() => onChange("custom")}
        >
          Custom
        </button>
      </div>

      <div className="custom-url-slot">
        {value === "custom" && (
          <input
            value={url}
            onChange={e => onUrlChange(e.target.value)}
            placeholder={placeholder}
          />
        )}
      </div>
    </div>
  );
}

export default function App() {
  const [initialConfig] = useState(() => getSharedConfig());

  const [shinyMode, setShinyMode] = useState(initialConfig.shinyMode);
  const [shinyUrl, setShinyUrl] = useState(initialConfig.shinyUrl);
  const [friskMode, setFriskMode] = useState(initialConfig.friskMode);
  const [friskUrl, setFriskUrl] = useState(initialConfig.friskUrl);
  const [allSoundsMode, setAllSoundsMode] = useState(initialConfig.allSoundsMode);
  const [signalBeamMode, setSignalBeamMode] = useState(initialConfig.signalBeamMode);

  const [loading, setLoading] = useState(false);
  const [generationProgress, setGenerationProgress] = useState(0);
  const [generationStage, setGenerationStage] = useState("Preparing your mod...");
  const [error, setError] = useState(null);
  const [shareStatus, setShareStatus] = useState("");

  useEffect(() => {
    if (!shareStatus) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      setShareStatus("");
    }, 2500);

    return () => window.clearTimeout(timeoutId);
  }, [shareStatus]);

  const [mostUsed, setMostUsed] = useState([]);
  const [latest, setLatest] = useState([]);

  const currentConfig = {
    allSoundsMode,
    shinyMode,
    shinyUrl,
    friskMode,
    friskUrl,
    signalBeamMode
  };

  useEffect(() => {
    window.history.replaceState(
      window.history.state,
      "",
      createConfigUrl(currentConfig)
    );
  }, [allSoundsMode, shinyMode, shinyUrl, friskMode, friskUrl, signalBeamMode]);

  async function loadLogs() {
    try {
      const res = await fetch(`${API_BASE}/api/logs`);

      if (!res.ok) {
        throw new Error();
      }

      const data = await res.json();

      setMostUsed(
        Array.isArray(data.mostUsed)
          ? data.mostUsed
          : []
      );

      setLatest(
        Array.isArray(data.latest)
          ? data.latest
          : []
      );
    } catch {
      setMostUsed([]);
      setLatest([]);
    }
  }

  useEffect(() => {
    loadLogs();
  }, []);

  async function shareConfiguration() {
    const shareUrl = createConfigUrl(currentConfig);

    try {
      if (navigator.clipboard?.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(shareUrl);
      } else {
        copyTextFallback(shareUrl);
      }
      setShareStatus("Link copied!");
    } catch {
      try {
        copyTextFallback(shareUrl);
        setShareStatus("Link copied!");
      } catch {
        setShareStatus("Unable to copy link.");
      }
    }
  }

  async function generateMod() {
    let stopWatchingProgress = () => {};

    setLoading(true);
    setGenerationProgress(0);
    setGenerationStage("Waiting for a generation slot...");
    setError(null);

    try {
      const generationId = window.crypto.randomUUID();

      stopWatchingProgress = watchModProgress(generationId, data => {
        const progress = Number(data?.progress);

        if (Number.isFinite(progress)) {
          setGenerationProgress(current =>
            Math.max(current, Math.min(99, Math.max(0, progress)))
          );
        }

        if (typeof data?.stage === "string" && data.stage) {
          setGenerationStage(data.stage);
        }
      });

      const res = await fetch(`${API_BASE}/api/mod`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Generation-Id": generationId
        },
        body: JSON.stringify({
          url: shinyUrl,
          shinyMode,
          friskMode,
          friskUrl,
          allSoundsMode,
          signalBeamMode
        })
      });

      if (!res.ok) {
        let message = "Generation failed";

        try {
          const data = await res.json();
          if (data?.error) message = data.error;
        } catch {}

        throw new Error(message);
      }

      const data = await res.json();

      if (!data?.downloadUrl) {
        throw new Error("The generated mod download URL is missing.");
      }

      stopWatchingProgress();
      setGenerationProgress(100);
      setGenerationStage("Your mod is ready!");

      const downloadLink = document.createElement("a");

      downloadLink.href = new URL(data.downloadUrl, API_BASE).toString();
      downloadLink.rel = "noopener";

      document.body.appendChild(downloadLink);
      downloadLink.click();
      downloadLink.remove();

      void loadLogs();
      await new Promise(resolve => window.setTimeout(resolve, 950));
    } catch (error) {
      setError(error.message || "Generation failed");
    } finally {
      stopWatchingProgress();
      setLoading(false);
    }
  }

  const canGenerate =
    !loading &&
    (shinyMode !== "custom" || shinyUrl.trim().length > 0) &&
    (friskMode !== "custom" || friskUrl.trim().length > 0);

  const latestYoutubeLogs = latest.filter(
    log => log?.shinyUrl || log?.friskUrl
  );

  const latestYoutubeEntries = latestYoutubeLogs.flatMap(
    log =>
      getYoutubeEntries(log).map(entry => ({
        ...entry,
        date: log.date,
        id: log.id
      }))
  );

  const latestVideo =
    latestYoutubeEntries.length > 0
      ? latestYoutubeEntries[0].url
      : null;

  return (
    <div
      className="page"
      style={{
        backgroundImage: `url(${bg})`
      }}
    >
      <NyanCat />
      <div className="overlay"></div>

      <div className="layout">
        <div className="card generator-card">
          <img
            src="https://img.pokemondb.net/sprites/black-white/anim/shiny/chatot.gif"
            alt="Shiny Chatot"
            className="sprite"
          />
          <br/><br/>
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              window.location.reload();
            }}
            className="github-link"
            style={{ margin: "0 8px auto" }}
          >
            <img src="/refresh.png" alt="Refresh" />
          </a>

          <a href="https://forums.pokemmo.com/index.php?/topic/198101-custom-shiny-frisk-sounds-online-tool/" target="_blank" rel="noopener noreferrer" className="github-link" style={{ margin: "0 8px" }}>
            <img src="/pokemmo.png" alt="PokeMMO" />
          </a>
          
          <a href="https://github.com/RoflSecurity" target="_blank" rel="noopener noreferrer" className="github-link" style={{ margin: "0 8px" }}>
            <img src="/github.png" alt="GitHub" />
          </a>

          <br/><br/>

          <h1>Custom Shiny & Frisk Sounds</h1>
          
          <div className="settings-grid">
            <SoundModeSelector
              title="Shiny particles"
              value={shinyMode}
              onChange={value => {
                setShinyMode(value);
                setShareStatus("");
              }}
              url={shinyUrl}
              onUrlChange={value => {
                setShinyUrl(value);
                setShareStatus("");
              }}
              placeholder="YouTube URL (first 8s)"
            />

            <SoundModeSelector
              title="Frisk and abilities"
              value={friskMode}
              onChange={value => {
                setFriskMode(value);
                setShareStatus("");
              }}
              url={friskUrl}
              onUrlChange={value => {
                setFriskUrl(value);
                setShareStatus("");
              }}
              placeholder="YouTube URL (first 8s)"
            />

            <div className="sound-section">
              <h3>Other game sounds</h3>
              <div className="mode-toggle mode-toggle--inline">
                <button
                  type="button"
                  className={allSoundsMode === "keep" ? "active" : ""}
                  onClick={() => {
                    setAllSoundsMode("keep");
                    setShareStatus("");
                  }}
                >
                  Keep others
                </button>

                <button
                  type="button"
                  className={allSoundsMode === "mute" ? "active" : ""}
                  onClick={() => {
                    setAllSoundsMode("mute");
                    setShareStatus("");
                  }}
                >
                  Mute others
                </button>
              </div>
            </div>

            <div className="sound-section">
              <h3>Signal Beam</h3>
              <div className="mode-toggle mode-toggle--inline">
                <button
                  type="button"
                  className={signalBeamMode === "keep" ? "active" : ""}
                  onClick={() => {
                    setSignalBeamMode("keep");
                    setShareStatus("");
                  }}
                >
                  Keep
                </button>

                <button
                  type="button"
                  className={signalBeamMode === "mute" ? "active" : ""}
                  onClick={() => {
                    setSignalBeamMode("mute");
                    setShareStatus("");
                  }}
                >
                  Mute
                </button>
              </div>
              <div className="section-description-slot">
                {signalBeamMode === "mute" && (
                  <p className="section-description">
                    also mute a shared pheno sound
                  </p>
                )}
              </div>
            </div>
          </div>

          <div className="action-buttons">
            <button
              className="generate-button"
              onClick={generateMod}
              disabled={!canGenerate}
            >
              {loading ? "Generating..." : "Generate Mod"}
            </button>

            <button
              type="button"
              className="generate-button"
              onClick={shareConfiguration}
            >
              SHARE
            </button>
          </div>

          {shareStatus && (
            <div
              style={{
                marginTop: "10px",
                color: "#e0e0e8",
                fontSize: "13px",
                textAlign: "center"
              }}
            >
              {shareStatus}
            </div>
          )}

          {loading && (
            <div className={`generation-progress${generationProgress >= 100 ? " generation-progress--complete" : ""}`} role="status" aria-live="polite">
              <div className="progress-ring">
                <svg viewBox="0 0 72 72" aria-hidden="true">
                  <circle className="progress-ring-track" cx="36" cy="36" r="30" />
                  <circle
                    className="progress-ring-value"
                    cx="36"
                    cy="36"
                    r="30"
                    style={{
                      strokeDasharray: 188.5,
                      strokeDashoffset: 188.5 * (1 - generationProgress / 100)
                    }}
                  />
                </svg>
                <span>{generationProgress}%</span>
              </div>
              <span className="progress-caption">{generationStage}</span>
            </div>
          )}

          {error && (
            <div className="error">
              {error}
            </div>
          )}
        </div>

        <div className="card stats-card">
          {mostUsed.length > 0 && (
            <div className="stats-video">
              <YoutubeEmbed url={mostUsed[0].url} />
            </div>
          )}

          <div className="stats-content">
            <div className="stats-header">
              <h2>Most used YouTube URLs... 👀</h2>
            </div>

            <div className="url-list">
              {mostUsed.length === 0 ? (
                <div className="empty">
                  ...
                </div>
              ) : (
                mostUsed.map(item => (
                  <div className="url-item" key={item.url}>
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="url-content"
                    >
                      <span className="url-title">
                        {item.title || "Unknown title"}
                      </span>

                      <span className="url-meta">
                        {item.count} use{item.count > 1 ? "s" : ""}
                      </span>
                    </a>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        <div className="card stats-card">
          {latestVideo && (
            <div className="stats-video">
              <YoutubeEmbed url={latestVideo} />
            </div>
          )}

          <div className="stats-content">
            <div className="stats-header">
              <h2>Latest used YouTube URLs... 👀</h2>
            </div>

            <div className="url-list">
              {latestYoutubeEntries.length === 0 ? (
                <div className="empty">
                  ...
                </div>
              ) : (
                latestYoutubeEntries.map(entry => (
                  <div
                    className="url-item"
                    key={`${entry.id}-${entry.url}`}
                  >
                    <a
                      href={entry.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="url-content"
                    >
                      <span className="url-title">
                        {entry.title}
                      </span>

                      <span className="url-meta">
                        {formatDate(entry.date)}
                      </span>
                    </a>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
      <footer className="site-footer">
        © <a href={`https://claim.roflsec.page`}>RoflSec</a> | <a href={`https://forums.pokemmo.com/index.php?/topic/198101-custom-shiny-frisk-sounds-online-tool/`}>Developement</a>: Earlam | Concept: BrokenJoker, NoGoodLife, Ishean | <a href={`${API_BASE}/api/test-mod`}>Debug</a>: jasean, Vagrah, ShababRezaul, seyy
      </footer>
      <Ad />
    </div>
  );
}
