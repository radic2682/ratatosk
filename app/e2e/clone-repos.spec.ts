// Clone dialog: pick a repository from the connected accounts. `#demo=picker&repos` connects a
// GitHub-style and a Forgejo-style mock account; `&repoerr` fails list reads until 다시 시도.
import type { Locator, Page } from "@playwright/test";
import { dialog, expect, open, test } from "./fixtures";

const picker = (page: Page) => page.locator(".picker");
const openClone = async (page: Page) => {
  await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
  return dialog(page);
};
const rows = (page: Page) => dialog(page).getByRole("option");
const names = (page: Page) => rows(page).locator(".clone-repo-name").allTextContents();
const search = (page: Page) => dialog(page).getByRole("combobox", { name: "저장소 검색" });
const accountTab = (page: Page, text: string) => dialog(page).getByRole("radio", { name: new RegExp(text) });

test.describe("clone: my repositories", () => {
  test("lists the first account's repositories, newest first, archived last, with chips and times", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    const d = await openClone(page);
    await expect(d.getByText("내 저장소").first()).toBeVisible();
    await expect(accountTab(page, "^dev@github")).toHaveAttribute("aria-checked", "true");
    await expect(accountTab(page, "dev@forge.example.org")).toHaveAttribute("aria-checked", "false");
    await expect(rows(page)).toHaveCount(7);
    expect(await names(page)).toEqual(["dev/notes", "dev/dotfiles", "dev/sandbox", "dev/ratatosk-fork", "acme-labs/api-gateway", "acme-labs/web-client", "acme-labs/legacy-importer"]);
    const notes = rows(page).first();
    await expect(notes.locator(".chip")).toHaveText(["비공개"]);
    await expect(notes.locator(".clone-repo-when")).toHaveText("12분 전");
    await expect(rows(page).nth(3).locator(".chip")).toHaveText(["포크"]);
    await expect(rows(page).last().locator(".chip")).toHaveText(["보관됨"]);
    // The list scrolls inside the dialog instead of growing it.
    const h = await d.locator(".clone-repos-list").evaluate((el) => el.getBoundingClientRect().height);
    expect(h).toBeLessThanOrEqual(262);
  });

  test("the account switcher shows the other account's repositories", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    await openClone(page);
    await accountTab(page, "dev@forge.example.org").click();
    await expect(rows(page)).toHaveCount(6);
    expect((await names(page))[0]).toBe("dev/homelab");
    expect((await names(page)).at(-1)).toBe("club/old-site");
    await accountTab(page, "^dev@github").click();
    await expect(rows(page)).toHaveCount(7);
  });

  test("search filters by name and description, and says when nothing matches", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    await openClone(page);
    await expect(rows(page)).toHaveCount(7);
    await search(page).fill("GATEWAY");
    await expect(rows(page)).toHaveCount(1);
    expect(await names(page)).toEqual(["acme-labs/api-gateway"]);
    await search(page).fill("dashboard");
    await expect(rows(page)).toHaveCount(1);
    expect(await names(page)).toEqual(["acme-labs/web-client"]);
    await search(page).fill("no-such-repo");
    await expect(rows(page)).toHaveCount(0);
    await expect(dialog(page).getByText("일치하는 저장소가 없습니다")).toBeVisible();
    await search(page).fill("");
    await expect(rows(page)).toHaveCount(7);
  });

  test("picking fills the address and folder name; ssh and https switch the address and are remembered", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    const d = await openClone(page);
    const url = d.getByLabel("저장소 주소");
    await expect(d.getByRole("radio", { name: "ssh" })).toHaveAttribute("aria-checked", "true");
    await rows(page).filter({ hasText: "dev/notes" }).click();
    await expect(url).toHaveValue("git@github.com:dev/notes.git");
    await expect(d.getByLabel("폴더 이름")).toHaveValue("notes");
    await expect(rows(page).first()).toHaveAttribute("aria-selected", "true");
    await d.getByRole("radio", { name: "https" }).click();
    await expect(url).toHaveValue("https://github.com/dev/notes.git");
    await expect(d.getByLabel("폴더 이름")).toHaveValue("notes");
    await rows(page).filter({ hasText: "dev/dotfiles" }).click();
    await expect(url).toHaveValue("https://github.com/dev/dotfiles.git");
    await expect(d.getByLabel("폴더 이름")).toHaveValue("dotfiles");
    // A typed address is not rewritten by the switch.
    await url.fill("git@git.example.com:team/widgets.git");
    await d.getByRole("radio", { name: "ssh" }).click();
    await expect(url).toHaveValue("git@git.example.com:team/widgets.git");
    await d.getByRole("radio", { name: "https" }).click();
    await d.getByRole("button", { name: "취소" }).click();
    const again = await openClone(page);
    await expect(again.getByRole("radio", { name: "https" })).toHaveAttribute("aria-checked", "true");
  });

  test("arrow keys move through the list and Enter picks", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    const d = await openClone(page);
    await search(page).click();
    await expect(rows(page).first()).toHaveClass(/act/);
    await search(page).press("ArrowDown");
    await search(page).press("ArrowDown");
    await expect(rows(page).nth(2)).toHaveClass(/act/);
    await search(page).press("ArrowUp");
    await search(page).press("Enter");
    await expect(d.getByLabel("저장소 주소")).toHaveValue("git@github.com:dev/dotfiles.git");
    await expect(d.getByLabel("폴더 이름")).toHaveValue("dotfiles");
    // Enter in the list does not start the clone.
    await expect(d).toBeVisible();
  });

  test("a picked repository clones into the folder name", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    const d = await openClone(page);
    await rows(page).filter({ hasText: "dev/sandbox" }).click();
    await d.getByRole("button", { name: "Clone", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const clones = await page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string; url?: string; dir?: string }[] } }).__ratatoskMock.requests.filter((r) => r.type === "clone"));
    expect(clones.map((c) => c.url)).toEqual(["git@github.com:dev/sandbox.git"]);
  });

  test("a failed read shows the message with details and retries", async ({ page }) => {
    await open(page, "picker", { flags: ["repos", "repoerr"] });
    const d = await openClone(page);
    const alert = d.locator(".clone-repos-list").getByRole("alert");
    await expect(alert).toContainText("서버에 연결하지 못했습니다.");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("error sending request");
    await alert.getByRole("button", { name: "다시 시도" }).click();
    await expect(rows(page)).toHaveCount(7);
    await expect(d.locator(".clone-repos-list").getByRole("alert")).toHaveCount(0);
  });

  test("the refresh button reads the list again", async ({ page }) => {
    await open(page, "picker", { flags: ["repos"] });
    const d = await openClone(page);
    await expect(rows(page)).toHaveCount(7);
    await d.getByRole("button", { name: "새로 고침" }).click();
    await expect(rows(page)).toHaveCount(7);
  });
});

test.describe("connect screen: my repositories", () => {
  const section = (page: Page) => page.getByRole("region", { name: "내 저장소" });
  // A click opens the repository read-only (see view-repo.spec.ts); the row's Clone button asks where to clone it.
  const cloneBtn = (page: Page, row: Locator) => row.getByRole("button", { name: /Clone/ });

  test("lists the repositories below the ssh servers in about five rows", async ({ page }) => {
    await open(page, null, { flags: ["repos"] });
    const s = section(page);
    await expect(s.getByRole("option")).toHaveCount(7);
    await expect(s.getByRole("radio", { name: /^dev@github/ })).toHaveAttribute("aria-checked", "true");
    const h = await s.locator(".clone-repos-list").evaluate((el) => el.getBoundingClientRect().height);
    expect(h).toBeLessThan(200);
    const hosts = (await page.locator("section[data-tour=hosts]").boundingBox())!;
    const box = (await s.boundingBox())!;
    expect(box.y).toBeGreaterThan(hosts.y + hosts.height - 1);
    expect((await page.locator(".demo-row").boundingBox())!.y).toBeGreaterThan(box.y);
    await s.getByRole("combobox", { name: "저장소 검색" }).fill("gateway");
    await expect(s.getByRole("option")).toHaveCount(1);
  });

  test("no account shows nothing new", async ({ page }) => {
    await open(page, null);
    await expect(section(page)).toHaveCount(0);
  });

  test("pick a repository, choose 이 컴퓨터: the picker opens with Clone filled in", async ({ page }) => {
    await open(page, null, { flags: ["repos"] });
    const dotfiles = section(page).getByRole("option").filter({ hasText: "dev/dotfiles" });
    await dotfiles.hover();
    await cloneBtn(page, dotfiles).click();
    const d = dialog(page);
    await expect(d).toContainText("어디에 Clone할까요?");
    await expect(d).toContainText("dev/dotfiles");
    await expect(d.getByRole("button", { name: /dev-server/ })).toBeVisible();
    await d.getByRole("button", { name: /이 컴퓨터/ }).click();
    await expect(picker(page)).toBeVisible();
    const clone = dialog(page);
    await expect(clone.getByLabel("저장소 주소")).toHaveValue("git@github.com:dev/dotfiles.git");
    await expect(clone.getByLabel("폴더 이름")).toHaveValue("dotfiles");
    // Used up: after closing it, Clone starts empty again.
    await clone.getByRole("button", { name: "취소" }).click();
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    await expect(dialog(page).getByLabel("저장소 주소")).toHaveValue("");
  });

  test("a server works too, and https follows the saved preference", async ({ page }) => {
    await open(page, null, { flags: ["repos"], storage: { "ratatosk.cloneProto": '"https"' } });
    const notes = section(page).getByRole("option").filter({ hasText: "dev/notes" });
    await notes.hover();
    await cloneBtn(page, notes).click();
    await dialog(page).getByRole("button", { name: /dev-server/ }).click();
    await expect(picker(page)).toBeVisible();
    await expect(dialog(page).getByLabel("저장소 주소")).toHaveValue("https://github.com/dev/notes.git");
  });

  test("취소 in the place chooser connects nothing", async ({ page }) => {
    await open(page, null, { flags: ["repos"] });
    const first = section(page).getByRole("option").first();
    await first.hover();
    await cloneBtn(page, first).click();
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(picker(page)).toHaveCount(0);
  });
});

test.describe("clone: no account", () => {
  test("shows one quiet line with a link to the account settings, and no list", async ({ page }) => {
    await open(page, "picker");
    const d = await openClone(page);
    await expect(d.getByText("GitHub, GitLab, Forgejo 계정을 연결하면 저장소를 골라서 Clone할 수 있습니다.")).toBeVisible();
    await expect(d.getByRole("listbox")).toHaveCount(0);
    await expect(d.getByRole("radio", { name: "https" })).toHaveCount(0);
    await d.getByRole("button", { name: "계정 연결" }).click();
    await expect(page.getByRole("dialog").last()).toContainText("계정을 연결하면 Pull Request와 이슈를 봅니다.");
  });
});
