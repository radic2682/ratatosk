// Where the mock has to answer like the real backend.
import { describe, expect, it } from "vitest";
import type { PromptPayload } from "../types";
import { createMockForge } from "./forge";
import { createMockBridge } from "./index";

describe("mock bridge", () => {
  it("a prompt names the connection attempt that asks", async () => {
    const mock = createMockBridge();
    const seen: PromptPayload[] = [];
    mock.onPrompt((p) => {
      seen.push(p);
      void mock.answerPrompt(p.promptId, null);
    });
    for (const id of ["first", "second"]) await expect(mock.connect("legacy-nas", undefined, undefined, id)).rejects.toBeTruthy();
    expect(seen.map((p) => p.sessionId)).toEqual(["first", "second"]);
  });

  it("connecting a server again keeps its host names unless new ones are given", async () => {
    const forge = createMockForge();
    const first = await forge.addAccount("gitlab", "https://gitlab.example.com", "t1", ["git-work"]);
    const again = await forge.addAccount("gitlab", "https://gitlab.example.com", "t2", []);
    expect(again).toMatchObject({ id: first.id, hosts: ["git-work"] });
    expect((await forge.addAccount("gitlab", "https://gitlab.example.com", "t3", ["other"])).hosts).toEqual(["other"]);
  });
});
