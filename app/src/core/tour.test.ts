import { describe, expect, it } from "vitest";
import { afterRun, bodyParts, clipRect, holeRect, placeCard, planTour, shouldAutoStart, TOUR_EDGE, TOUR_GAP, tourSteps, type Rect, type TourStep } from "./tour";

const step = (id: string): TourStep => ({ id, target: id, title: id, body: id });
const steps = ["hosts", "graph", "chips", "changes", "commit", "sync", "menu"].map(step);
const on = (...ids: string[]) => (s: TourStep) => ids.includes(s.id);

describe("tour steps", () => {
  it("has 5 to 7 steps with unique ids and a target each", () => {
    const all = tourSteps();
    expect(all.length).toBeGreaterThanOrEqual(5);
    expect(all.length).toBeLessThanOrEqual(7);
    expect(new Set(all.map((s) => s.id)).size).toBe(all.length);
    for (const s of all) expect(s.target).toBeTruthy();
  });
});

describe("planTour", () => {
  it("skips steps whose target isn't on screen", () => {
    expect(planTour(steps, on("hosts", "menu"), [], "auto").map((s) => s.id)).toEqual(["hosts", "menu"]);
  });

  it("keeps the step order", () => {
    expect(planTour(steps, on("menu", "graph", "sync"), [], "manual").map((s) => s.id)).toEqual(["graph", "sync", "menu"]);
  });

  it("auto shows only unseen steps; manual shows all present", () => {
    const present = on("graph", "chips", "changes", "commit", "sync", "menu");
    const seen = ["hosts", "menu"];
    expect(planTour(steps, present, seen, "auto").map((s) => s.id)).toEqual(["graph", "chips", "changes", "commit", "sync"]);
    expect(planTour(steps, present, seen, "manual").map((s) => s.id)).toEqual(["graph", "chips", "changes", "commit", "sync", "menu"]);
  });

  it("first launch, then the first repo: the connect steps aren't repeated", () => {
    const first = planTour(steps, on("hosts", "menu"), [], "auto");
    const after = afterRun([], first.map((s) => s.id), false);
    expect(after.dismissed).toBe(false);
    const repo = planTour(steps, on("graph", "chips", "changes", "commit", "sync", "menu"), after.seen, "auto");
    expect(repo.map((s) => s.id)).toEqual(["graph", "chips", "changes", "commit", "sync"]);
    const done = afterRun(after.seen, repo.map((s) => s.id), false);
    expect(planTour(steps, () => true, done.seen, "auto")).toEqual([]);
  });

  it("auto start needs an unseen step and the tour not skipped", () => {
    expect(shouldAutoStart([step("graph")], false)).toBe(true);
    expect(shouldAutoStart([], false)).toBe(false);
    expect(shouldAutoStart([step("graph")], true)).toBe(false);
  });

  it("skipping turns the auto tour off and still records what was shown", () => {
    expect(afterRun(["hosts"], ["graph", "hosts"], true)).toEqual({ seen: ["hosts", "graph"], dismissed: true });
  });
});

describe("bodyParts", () => {
  it("splits key caps out of the text", () => {
    expect(bodyParts("Press {k:Ctrl+P} now")).toEqual([
      { text: "Press ", key: false },
      { text: "Ctrl+P", key: true },
      { text: " now", key: false },
    ]);
    expect(bodyParts("plain")).toEqual([{ text: "plain", key: false }]);
  });
});

describe("holeRect", () => {
  it("pads the target", () => {
    expect(holeRect({ left: 100, top: 100, width: 40, height: 20 })).toEqual({ left: 94, top: 94, width: 52, height: 32 });
  });

  it("keeps the ring inside the window for a target on its edge", () => {
    // A title-bar button flush with the top and right edges of a 1440×900 window.
    expect(holeRect({ left: 1400, top: 0, width: 40, height: 36 }, 1440, 900)).toEqual({ left: 1394, top: 2, width: 44, height: 40 });
  });
});

describe("placeCard", () => {
  const card = { width: 320, height: 160 };
  const vw = 1600;
  const vh = 1000;
  const covers = (place: { left: number; top: number }, target: Rect) => {
    const h = holeRect(target);
    return place.left < h.left + h.width && h.left < place.left + card.width && place.top < h.top + h.height && h.top < place.top + card.height;
  };

  it("centres the card without a target", () => {
    expect(placeCard(null, card, vw, vh)).toEqual({ left: 640, top: 420, side: null, arrow: 0 });
  });

  it("uses the preferred side when it fits", () => {
    const target = { left: 600, top: 300, width: 200, height: 40 };
    const p = placeCard(target, card, vw, vh, "right");
    expect(p.side).toBe("right");
    expect(p.left).toBe(holeRect(target).left + holeRect(target).width + TOUR_GAP);
    expect(covers(p, target)).toBe(false);
  });

  it("falls back to another side near the window edge", () => {
    const target = { left: 1500, top: 300, width: 80, height: 30 };
    const p = placeCard(target, card, vw, vh, "right");
    expect(p.side).not.toBe("right");
    expect(covers(p, target)).toBe(false);
    expect(p.left).toBeGreaterThanOrEqual(TOUR_EDGE);
    expect(p.left + card.width).toBeLessThanOrEqual(vw - TOUR_EDGE);
  });

  it("never covers its target, whatever the size and place", () => {
    for (const target of [
      { left: 0, top: 0, width: 1200, height: 900 },
      { left: 256, top: 76, width: 950, height: 920 },
      { left: 1200, top: 600, width: 394, height: 394 },
      { left: 10, top: 960, width: 30, height: 30 },
    ]) {
      const p = placeCard(target, card, vw, vh);
      if (p.side) expect(covers(p, target)).toBe(false);
    }
  });

  it("clips a tall target to the window", () => {
    expect(clipRect({ left: -10, top: 100, width: 300, height: 5000 }, vw, vh)).toEqual({ left: 0, top: 100, width: 290, height: 900 });
  });
});
