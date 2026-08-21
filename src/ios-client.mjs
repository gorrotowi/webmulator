// WebDriverAgent (WDA) HTTP client — the iOS control plane.
//
// WDA runs inside the booted simulator and exposes an Appium-style REST API
// on the host's localhost (the simulator shares the host network). We use it
// for touch, swipe, hardware buttons and text entry. Device-level operations
// (screenshot, boot, shutdown) go through `simctl` (see simctl.mjs).

const WDA_DEFAULT_PORT = 8100;

export class IosControl {
  /**
   * @param {object} opts
   * @param {string} opts.udid
   * @param {number} [opts.port=8100]
   */
  constructor({ udid, port = WDA_DEFAULT_PORT }) {
    this.udid = udid;
    this.port = port;
    this.base = `http://localhost:${port}`;
    this.sessionId = null;
    this.scale = null; // logical points -> pixels scale (from /status)
  }

  #fetch(path, { method = "GET", body } = {}) {
    return fetch(`${this.base}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    }).then(async (res) => {
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not json */
      }
      if (!res.ok) {
        throw new Error(json?.value?.message || json?.value?.error || `${res.status} ${text.slice(0, 120)}`);
      }
      return json;
    });
  }

  /** Probe: is WDA reachable? Returns {port, screen} (point size + scale) or null. */
  static async probe(port = WDA_DEFAULT_PORT) {
    try {
      const json = await fetch(`http://localhost:${port}/wda/screen`, {
        signal: AbortSignal.timeout(2500),
      }).then((r) => r.json());
      const v = json?.value ?? {};
      if (v.screenSize?.width && v.screenSize?.height) {
        return { port, screen: v };
      }
      return null;
    } catch {
      return null;
    }
  }

  async ready() {
    await this.#fetch("/status");
  }

  /** Start a WDA session (cached). */
  async session() {
    if (this.sessionId) return this.sessionId;
    const json = await this.#fetch("/session", {
      method: "POST",
      body: { capabilities: { alwaysMatch: {} } },
    });
    this.sessionId = json?.sessionId ?? json?.value?.sessionId ?? null;
    if (!this.sessionId) throw new Error("WDA did not return a session id");
    // Pixel scale for coordinate mapping (points = pixels / scale).
    const screen = await this.#fetch("/wda/screen").catch(() => null);
    this.scale = screen?.value?.scale ?? null;
    return this.sessionId;
  }

  #pt(x, y) {
    // Convert browser (pixel-space) coords to WDA point coords.
    if (this.scale && this.scale > 1) {
      return { x: Math.round(x / this.scale), y: Math.round(y / this.scale) };
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  async tap(x, y) {
    const sid = await this.session();
    const { x: px, y: py } = this.#pt(x, y);
    await this.#fetch(`/session/${sid}/wda/tap`, { method: "POST", body: { x: px, y: py } });
  }

  async swipe(x1, y1, x2, y2, durationMs = 200) {
    const sid = await this.session();
    const a = this.#pt(x1, y1);
    const b = this.#pt(x2, y2);
    await this.#fetch(`/session/${sid}/wda/swipe`, {
      method: "POST",
      body: { fromX: a.x, fromY: a.y, toX: b.x, toY: b.y, duration: durationMs },
    });
  }

  /** Hardware button: home | volumeUp | volumeDown | lock | etc. */
  async pressButton(name) {
    const sid = await this.session();
    await this.#fetch(`/session/${sid}/wda/pressButton`, {
      method: "POST",
      body: { name },
    });
  }

  /** Type text (already-focused field). */
  async typeText(text) {
    const sid = await this.session();
    await this.#fetch(`/session/${sid}/keys`, {
      method: "POST",
      body: { value: [text] },
    });
  }

  async screenshot() {
    const sid = await this.session();
    const json = await this.#fetch(`/session/${sid}/screenshot`);
    const b64 = json?.value;
    if (!b64) throw new Error("WDA screenshot failed");
    return Buffer.from(b64, "base64");
  }
}
