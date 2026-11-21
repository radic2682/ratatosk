import { describe, expect, it } from "vitest";
import type { HostEntry } from "../bridge";
import { filterHosts } from "./hostFilter";

const h = (alias: string, hostname: string | null, user: string | null = null): HostEntry => ({ alias, hostname, user, port: null, proxyJump: null });
const hosts = [h("dev-server", "dev.example.com", "alice"), h("db-01", "db-01.example.test", "dba"), h("Web-01", null, "deploy"), h("build", "10.0.12.7", "ci")];

describe("filterHosts", () => {
  it("returns everything for an empty or blank query", () => {
    expect(filterHosts(hosts, "")).toBe(hosts);
    expect(filterHosts(hosts, "   ")).toBe(hosts);
  });
  it("matches alias, host name and user, ignoring case", () => {
    expect(filterHosts(hosts, "WEB").map((x) => x.alias)).toEqual(["Web-01"]);
    expect(filterHosts(hosts, "example.test").map((x) => x.alias)).toEqual(["db-01"]);
    expect(filterHosts(hosts, "alice").map((x) => x.alias)).toEqual(["dev-server"]);
    expect(filterHosts(hosts, "10.0.12").map((x) => x.alias)).toEqual(["build"]);
  });
  it("needs every word and matches user@host", () => {
    expect(filterHosts(hosts, "db dba").map((x) => x.alias)).toEqual(["db-01"]);
    expect(filterHosts(hosts, "db alice")).toEqual([]);
    expect(filterHosts(hosts, "dba@db-01").map((x) => x.alias)).toEqual(["db-01"]);
  });
  it("finds nothing for an unknown word", () => {
    expect(filterHosts(hosts, "zzz")).toEqual([]);
  });
});
