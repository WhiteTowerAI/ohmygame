// Falling petals, rain, snow, or floating magic embers over the stage, drawn on one 2D canvas.
const KINDS = {
  petals: { count: 46, speed: [40, 90], size: [10, 18], drift: 60 },
  snow: { count: 120, speed: [30, 80], size: [3, 8], drift: 30 },
  rain: { count: 260, speed: [1300, 1800], size: [18, 34], drift: 0 },
  embers: { count: 68, speed: [-48, -16], size: [3, 9], drift: 26 },
};

export class Weather {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.kind = "";
    this.bits = [];
    this.last = 0;
    this.frame = (now) => this.draw(now);
  }

  set(kind, amount = 1) {
    if (!KINDS[kind]) kind = "";
    if (kind === this.kind && this.amount === amount) return;
    this.kind = kind;
    this.amount = amount;
    const spec = KINDS[kind];
    this.bits = spec ? Array.from({ length: Math.round(spec.count * amount) }, () => this.spawn(spec, true)) : [];
    if (!kind) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    else if (!this.running) {
      this.running = true;
      this.last = performance.now();
      requestAnimationFrame(this.frame);
    }
  }

  spawn(spec, anywhere) {
    const r = (a, b) => a + Math.random() * (b - a);
    const rising = spec.speed[0] < 0;
    return {
      x: r(-50, this.canvas.width + 50),
      y: anywhere
        ? r(0, this.canvas.height)
        : rising
          ? r(this.canvas.height + 10, this.canvas.height + 120)
          : r(-120, -10),
      v: r(...spec.speed),
      s: r(...spec.size),
      a: r(0, Math.PI * 2),
      spin: r(-2, 2),
      phase: r(0, Math.PI * 2),
      hue: Math.random() < 0.55 ? 0 : 1,
    };
  }

  draw(now) {
    if (!this.kind) {
      this.running = false;
      return;
    }
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const { ctx, canvas } = this;
    const spec = KINDS[this.kind];
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const b of this.bits) {
      b.y += b.v * dt;
      b.phase += dt * (this.kind === "embers" ? 1.6 : 1);
      b.x += Math.sin(b.phase) * spec.drift * dt + (this.kind === "rain" ? -b.v * 0.18 * dt : 0);
      b.a += b.spin * dt;
      if (this.kind === "embers") {
        if (b.y < -40) Object.assign(b, this.spawn(spec, false));
        const pulse = 0.38 + 0.62 * (0.5 + 0.5 * Math.sin(b.phase * 2.1));
        const r = b.s * (1.7 + pulse * 0.8);
        const grad = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, r);
        if (b.hue === 0) {
          grad.addColorStop(0, `rgba(255, 224, 152, ${0.95 * pulse})`);
          grad.addColorStop(0.45, `rgba(232, 168, 96, ${0.42 * pulse})`);
          grad.addColorStop(1, "rgba(232, 168, 96, 0)");
        } else {
          grad.addColorStop(0, `rgba(236, 198, 255, ${0.92 * pulse})`);
          grad.addColorStop(0.45, `rgba(176, 128, 255, ${0.4 * pulse})`);
          grad.addColorStop(1, "rgba(176, 128, 255, 0)");
        }
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(b.x, b.y, r, 0, Math.PI * 2);
        ctx.fill();
      } else {
        if (b.y > canvas.height + 40) Object.assign(b, this.spawn(spec, false));
        if (this.kind === "petals") {
          ctx.save();
          ctx.translate(b.x, b.y);
          ctx.rotate(b.a);
          ctx.scale(1, 0.55 + 0.45 * Math.sin(b.phase * 2));
          ctx.fillStyle = "rgba(255, 196, 214, 0.9)";
          ctx.beginPath();
          ctx.ellipse(0, 0, b.s, b.s * 0.6, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else if (this.kind === "snow") {
          ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
          ctx.beginPath();
          ctx.arc(b.x, b.y, b.s / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.strokeStyle = "rgba(200, 220, 255, 0.45)";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(b.x, b.y);
          ctx.lineTo(b.x - b.s * 0.18, b.y + b.s);
          ctx.stroke();
        }
      }
    }
    requestAnimationFrame(this.frame);
  }
}
