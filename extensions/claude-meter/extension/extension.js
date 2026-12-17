// Claude Meter — GNOME Shell extension showing Claude Code usage.
import GLib from "gi://GLib";
import Gio from "gi://Gio";
import Soup from "gi://Soup?version=3.0";
import St from "gi://St";
import Clutter from "gi://Clutter";
import GObject from "gi://GObject";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

const STARTUP_GRACE_SECONDS = 60;
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const USAGE_PAGE = "https://claude.ai/settings/usage";
const REFRESH_SECONDS = 300;
// After HTTP 429, wait at least this long (or the server's Retry-After), doubling per repeat.
const RATE_LIMIT_MIN_SECONDS = 120,
  RATE_LIMIT_MAX_SECONDS = 900;
// A 429 while the shown data is younger than this is not flagged: the meter
// just backs off quietly and keeps the last values.
const RATE_LIMIT_QUIET_SECONDS = 30 * 60;
const WARN = 75,
  CRIT = 90;
const MINI_W = 30,
  BAR_W = 280;

const levelClass = (pct) =>
  pct >= CRIT ? "cm-crit" : pct >= WARN ? "cm-warn" : "cm-ok";

function fmtReset(iso) {
  if (!iso) return "";
  const t = GLib.DateTime.new_from_iso8601(iso, null);
  if (!t) return "";
  const secs = Math.floor(t.difference(GLib.DateTime.new_now_utc()) / 1e6);
  if (secs <= 0) return "Resets now";
  const d = Math.floor(secs / 86400),
    h = Math.floor((secs % 86400) / 3600),
    m = Math.floor((secs % 3600) / 60);
  const left = d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
  return `Resets in ${left} · ${t.to_local().format("%a %H:%M")}`;
}

// GoodOS (macOS) accent colours per org.gnome.desktop.interface accent-color,
// same table as MAC in GoodOS's accentColors.js.
const ACCENTS = {
  blue: "#2b8cff",
  teal: "#30b0c7",
  green: "#26a69a",
  yellow: "#ffd033",
  orange: "#ff9533",
  red: "#ef5157",
  pink: "#ff66ad",
  purple: "#a8359c",
  slate: "#8c8c8c",
};
let ifaceSettings = null;
const liveBars = new Set();

// Kept at module level so it survives disable/enable (GNOME turns the
// extension off on screen lock and back on at unlock).
// Times are wall-clock (GLib.get_real_time): monotonic time stops during
// suspend, which made hours-old data look fresh after resume.
const state = {
  rateLimitedUntil: 0, // wall-clock µs
  rateLimitHits: 0,
  lastSuccess: 0, // wall-clock µs
  lastData: null,
};

function accentColor() {
  const name = ifaceSettings?.get_string("accent-color") ?? "blue";
  return ACCENTS[name] ?? ACCENTS.blue;
}

// A track with a coloured fill whose width is set in pixels.
// okColor: fill colour at normal levels (default: accent; false: from CSS).
// panel: top-bar bar. Fill and track take the bar's text colour (light and
// dark bar) instead of the accent / warning colours; the popover keeps them.
function makeBar(trackClass, fillClass, width, okColor = null, panel = false) {
  const track = new St.Widget({
    style_class: trackClass,
    width,
    y_align: Clutter.ActorAlign.CENTER,
  });
  const fill = new St.Widget({ style_class: `${fillClass} cm-ok`, width: 0 });
  track.add_child(fill);
  let level = "cm-ok";
  const panelFg = () => {
    if (!panel) return null;
    // Light or dark bar alike (1.7): top-bar bars are the bar's text colour.
    return track.peek_theme_node()?.get_foreground_color() ?? null;
  };
  const paint = () => {
    const fg = panelFg();
    if (fg) {
      const rgb = `${fg.red}, ${fg.green}, ${fg.blue}`;
      fill.style = `background-color: rgb(${rgb});`;
      track.style = `background-color: rgba(${rgb}, 0.22);`;
      return;
    }
    track.style = null;
    fill.style =
      level === "cm-ok" && okColor !== false
        ? `background-color: ${okColor ?? accentColor()};`
        : null;
  };
  if (panel) track.connect("style-changed", paint);
  const bar = {
    track,
    paint,
    set(pct) {
      fill.width = Math.round(
        (width * Math.min(Math.max(pct ?? 0, 0), 100)) / 100,
      );
      level = levelClass(pct ?? 0);
      fill.style_class = `${fillClass} ${level}`;
      paint();
    },
  };
  liveBars.add(bar);
  track.connect("destroy", () => liveBars.delete(bar));
  paint();
  return bar;
}

class UsageSection {
  constructor(title) {
    this.item = new PopupMenu.PopupBaseMenuItem({
      reactive: false,
      can_focus: false,
    });
    const box = new St.BoxLayout({
      style_class: "cm-section",
      orientation: Clutter.Orientation.VERTICAL,
      x_expand: true,
    });
    const header = new St.BoxLayout({ x_expand: true });
    header.add_child(
      new St.Label({ text: title, style_class: "cm-title", x_expand: true }),
    );
    this.value = new St.Label({ text: "—", style_class: "cm-value" });
    header.add_child(this.value);
    this.bar = makeBar("cm-track", "cm-fill", BAR_W);
    this.sub = new St.Label({ text: "", style_class: "cm-sub" });
    box.add_child(header);
    box.add_child(this.bar.track);
    box.add_child(this.sub);
    this.item.add_child(box);
  }

  update(entry) {
    const pct = entry?.utilization;
    this.value.text = pct == null ? "n/a" : `${Math.round(pct)}%`;
    this.bar.set(pct);
    this.sub.text = fmtReset(entry?.resets_at);
  }
}

const Indicator = GObject.registerClass(
  class Indicator extends PanelMenu.Button {
    _init(ext) {
      super._init(0.5, "Claude Meter");
      this._ext = ext;
      this._session = new Soup.Session({
        timeout: 15,
        user_agent: "claude-meter",
      });

      // Top bar: spark icon + two stacked mini bars + session %.
      const box = new St.BoxLayout({
        style_class: "cm-panel",
        y_align: Clutter.ActorAlign.CENTER,
      });
      box.add_child(
        new St.Label({ text: "✻", y_align: Clutter.ActorAlign.CENTER }),
      );
      const bars = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style: "spacing: 3px;",
        y_align: Clutter.ActorAlign.CENTER,
      });
      this._miniS = makeBar("cm-mini-track", "cm-mini-fill", MINI_W, null, true);
      this._miniW = makeBar("cm-mini-track", "cm-mini-fill", MINI_W, null, true);
      bars.add_child(this._miniS.track);
      bars.add_child(this._miniW.track);
      box.add_child(bars);
      this._pct = new St.Label({
        text: "",
        style_class: "cm-pct",
        y_align: Clutter.ActorAlign.CENTER,
      });
      this._errMark = new St.Label({
        text: "!",
        style_class: "cm-err",
        visible: false,
        y_align: Clutter.ActorAlign.CENTER,
      });
      box.add_child(this._pct);
      box.add_child(this._errMark);
      this.add_child(box);

      // Dropdown: error banner (hidden until a fetch fails), then usage.
      this._banner = new PopupMenu.PopupBaseMenuItem({
        reactive: false,
        can_focus: false,
      });
      this._banner.visible = false;
      const bannerBox = new St.BoxLayout({
        style_class: "cm-banner",
        x_expand: true,
      });
      bannerBox.add_child(
        new St.Icon({
          icon_name: "dialog-warning-symbolic",
          style_class: "cm-banner-icon",
          y_align: Clutter.ActorAlign.START,
        }),
      );
      const bannerText = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
      });
      bannerText.add_child(
        new St.Label({
          text: "Couldn't update usage",
          style_class: "cm-banner-title",
        }),
      );
      this._bannerMsg = new St.Label({
        text: "",
        style_class: "cm-banner-msg",
        width: BAR_W - 30,
      });
      this._bannerMsg.clutter_text.line_wrap = true;
      this._bannerMsg.clutter_text.ellipsize = 0; // Pango.EllipsizeMode.NONE
      bannerText.add_child(this._bannerMsg);
      bannerBox.add_child(bannerText);
      this._banner.add_child(bannerBox);
      this.menu.addMenuItem(this._banner);

      this._sess = new UsageSection("Session (5 hours)");
      this._week = new UsageSection("Weekly");
      this.menu.addMenuItem(this._sess.item);
      this.menu.addMenuItem(this._week.item);
      this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
      this.menu.addAction("Refresh now", () => this.refresh(true));
      this.menu.addAction("Open usage page", () =>
        Gio.AppInfo.launch_default_for_uri(USAGE_PAGE, null),
      );

      // At login the network is often not up yet: refresh as soon as it is.
      this._netMon = Gio.NetworkMonitor.get_default();
      this._netId = this._netMon.connect("network-changed", (_m, available) => {
        if (available && (this._failing || this._stale())) this.refresh();
      });

      // Resume from suspend: the refresh timer doesn't count suspended
      // time, so fetch now (shortly, to let the network come back).
      this._sleepSub = Gio.DBus.system.signal_subscribe(
        "org.freedesktop.login1",
        "org.freedesktop.login1.Manager",
        "PrepareForSleep",
        "/org/freedesktop/login1",
        null,
        Gio.DBusSignalFlags.NONE,
        (_c, _s, _p, _i, _n, params) => {
          const [sleeping] = params.deepUnpack();
          if (sleeping) return;
          this._graceUntil =
            GLib.get_monotonic_time() + STARTUP_GRACE_SECONDS * 1e6;
          this._refreshSoon(3);
        },
      );

      // Claude Code renews the login token in ~/.claude/.credentials.json:
      // when that file changes after a failure, retry straight away.
      try {
        const credFile = Gio.File.new_for_path(
          GLib.build_filenamev([GLib.get_home_dir(), ".claude", ".credentials.json"]),
        );
        this._credMon = credFile.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._credId = this._credMon.connect("changed", () => {
          if (this._failing) this._refreshSoon(1);
        });
      } catch (e) {
        console.warn(`Claude Meter: can't watch credentials: ${e.message}`);
      }

      // Startup failures (network/credentials not ready yet) are expected:
      // don't flag them until this grace period has passed.
      this._graceUntil =
        GLib.get_monotonic_time() + STARTUP_GRACE_SECONDS * 1e6;
      // When the grace period ends, flag a failure that is still ongoing.
      this._graceId = GLib.timeout_add_seconds(
        GLib.PRIORITY_DEFAULT,
        STARTUP_GRACE_SECONDS,
        () => {
          this._graceId = 0;
          if (this._failing) this._setErrorShown(true);
          return GLib.SOURCE_REMOVE;
        },
      );
      // Re-enabled (e.g. after unlock): reuse recent data and any ongoing
      // rate-limit wait instead of fetching straight away.
      if (state.lastData) this._showData(state.lastData);
      const now = GLib.get_real_time();
      if (now < state.rateLimitedUntil) {
        this._failing = true;
        this._scheduleRetry(Math.ceil((state.rateLimitedUntil - now) / 1e6));
      } else if (this._stale()) {
        this.refresh();
      }
      this._timer = GLib.timeout_add_seconds(
        GLib.PRIORITY_DEFAULT,
        REFRESH_SECONDS,
        () => {
          // A pending retry already covers the next fetch.
          if (!this._retryId) this.refresh();
          return GLib.SOURCE_CONTINUE;
        },
      );
    }

    // Last good data is older than one refresh period (wall clock).
    _stale() {
      return GLib.get_real_time() - state.lastSuccess >= REFRESH_SECONDS * 1e6;
    }

    // Refresh after `secs` seconds; repeated calls collapse into one.
    _refreshSoon(secs) {
      if (this._soonId) GLib.source_remove(this._soonId);
      this._soonId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
        this._soonId = 0;
        if (this._retryId) {
          GLib.source_remove(this._retryId);
          this._retryId = 0;
        }
        this.refresh();
        return GLib.SOURCE_REMOVE;
      });
    }

    _readToken() {
      try {
        const path = GLib.build_filenamev([
          GLib.get_home_dir(),
          ".claude",
          ".credentials.json",
        ]);
        const [, bytes] = GLib.file_get_contents(path);
        return JSON.parse(new TextDecoder().decode(bytes)).claudeAiOauth
          .accessToken;
      } catch {
        return null;
      }
    }

    refresh(manual = false) {
      // While rate-limited, skip all refreshes until the wait is over.
      const left = state.rateLimitedUntil - GLib.get_real_time();
      if (left > 0) {
        this._scheduleRetry(Math.ceil(left / 1e6));
        if (manual)
          this._showError(
            `Usage API is rate-limiting requests (HTTP 429). Trying again in ${Math.ceil(left / 60e6)} min.`,
          );
        return;
      }
      const token = this._readToken();
      if (!token) {
        this._showError("Not signed in: run `claude` and log in");
        this._scheduleRetry();
        return;
      }
      const msg = Soup.Message.new("GET", USAGE_URL);
      msg.request_headers.append("Authorization", `Bearer ${token}`);
      msg.request_headers.append("anthropic-beta", "oauth-2025-04-20");
      this._session.send_and_read_async(
        msg,
        GLib.PRIORITY_DEFAULT,
        null,
        (sess, res) => {
          try {
            const bytes = sess.send_and_read_finish(res);
            // status_code is a plain uint; get_status() returns a Soup.Status
            // enum, which throws for codes libsoup doesn't list (e.g. 429).
            const status = msg.status_code;
            if (status === 401)
              throw new Error("Login expired: open Claude Code to refresh it");
            if (status === 429) {
              if (!this._destroyed) this._handleRateLimit(msg);
              return;
            }
            if (status !== 200)
              throw new Error(`Usage request failed (HTTP ${status})`);
            const data = JSON.parse(
              new TextDecoder().decode(bytes.get_data()),
            );
            state.rateLimitHits = 0;
            state.rateLimitedUntil = 0;
            state.lastSuccess = GLib.get_real_time();
            state.lastData = data;
            this._showData(data);
          } catch (e) {
            if (!this._destroyed) {
              this._showError(e.message);
              this._scheduleRetry();
            }
          }
        },
      );
    }

    // HTTP 429: back off for the server's Retry-After if given, otherwise
    // 2, 4, 8 ... up to 15 min, instead of the quick-retry schedule.
    _handleRateLimit(msg) {
      let wait = null;
      const ra = msg.response_headers?.get_one("Retry-After");
      if (ra && /^\d+$/.test(ra.trim())) wait = parseInt(ra, 10);
      else if (ra && !isNaN(Date.parse(ra)))
        wait = Math.ceil((Date.parse(ra) - Date.now()) / 1000);
      const hits = state.rateLimitHits;
      state.rateLimitHits = hits + 1;
      wait ??= RATE_LIMIT_MIN_SECONDS * 2 ** hits;
      wait = Math.max(RATE_LIMIT_MIN_SECONDS, Math.min(wait, RATE_LIMIT_MAX_SECONDS));
      state.rateLimitedUntil = GLib.get_real_time() + wait * 1e6;
      const mins = Math.ceil(wait / 60);
      const text = `Usage API is rate-limiting requests (HTTP 429). Trying again in ${mins} min.`;
      const age = GLib.get_real_time() - state.lastSuccess;
      if (this._hasData && age < RATE_LIMIT_QUIET_SECONDS * 1e6) {
        console.warn(`Claude Meter: ${text} (last data ${Math.round(age / 60e6)} min old, not flagged)`);
        this._bannerMsg.text = `${text}\nShowing the last values received.`;
        this._failing = true;
      } else {
        this._showError(text);
      }
      if (this._retryId) {
        GLib.source_remove(this._retryId);
        this._retryId = 0;
      }
      this._scheduleRetry(wait);
    }

    // Retry quickly after a failure (5s, 10s, 20s, ... up to 2 min),
    // or after `delay` seconds when given.
    _scheduleRetry(delay = null) {
      this._failing = true;
      if (this._retryId) return;
      if (delay == null) {
        delay = Math.min(5 * 2 ** (this._retries ?? 0), 120);
        this._retries = (this._retries ?? 0) + 1;
      }
      this._retryId = GLib.timeout_add_seconds(
        GLib.PRIORITY_DEFAULT,
        delay,
        () => {
          this._retryId = 0;
          this.refresh();
          return GLib.SOURCE_REMOVE;
        },
      );
    }

    _showData(data) {
      if (this._destroyed) return;
      this._failing = false;
      this._retries = 0;
      if (this._retryId) {
        GLib.source_remove(this._retryId);
        this._retryId = 0;
      }
      this._hasData = true;
      const s = data.five_hour,
        w = data.seven_day;
      this._sess.update(s);
      this._week.update(w);
      this._miniS.set(s?.utilization);
      this._miniW.set(w?.utilization);
      this._pct.text =
        s?.utilization == null ? "" : `${Math.round(s.utilization)}%`;
      this._lastError = null;
      this._setErrorShown(false);
    }

    _showError(text) {
      if (text !== this._lastError) console.warn(`Claude Meter: ${text}`);
      this._lastError = text;
      this._bannerMsg.text = this._hasData
        ? `${text}\nShowing the last values received.`
        : text;
      if (GLib.get_monotonic_time() < this._graceUntil) return;
      this._setErrorShown(true);
    }

    // The top-bar "!" and the dropdown banner always show together.
    _setErrorShown(shown) {
      this._errMark.visible = shown;
      this._banner.visible = shown;
    }

    destroy() {
      this._destroyed = true;
      if (this._timer) GLib.source_remove(this._timer);
      if (this._retryId) GLib.source_remove(this._retryId);
      if (this._graceId) GLib.source_remove(this._graceId);
      if (this._soonId) GLib.source_remove(this._soonId);
      if (this._netId) this._netMon.disconnect(this._netId);
      if (this._sleepSub) Gio.DBus.system.signal_unsubscribe(this._sleepSub);
      if (this._credId) this._credMon.disconnect(this._credId);
      this._credMon?.cancel();
      this._session.abort();
      super.destroy();
    }
  },
);

export default class ClaudeMeterExtension extends Extension {
  enable() {
    ifaceSettings = new Gio.Settings({
      schema_id: "org.gnome.desktop.interface",
    });
    this._accentId = ifaceSettings.connect("changed::accent-color", () =>
      liveBars.forEach((b) => b.paint()),
    );
    this._indicator = new Indicator(this);
    Main.panel.addToStatusArea(this.uuid, this._indicator, 0, "right");
  }

  disable() {
    this._indicator?.destroy();
    this._indicator = null;
    ifaceSettings?.disconnect(this._accentId);
    ifaceSettings = null;
    liveBars.clear();
    this._indicator = null;
  }
}
