import { dialog, expect, open, test, view, waitRepo } from "./fixtures";

test.describe("connect screen", () => {
  test("lists ssh config hosts with address, jump host and mode menu", async ({ page }) => {
    await open(page, null);
    const hosts = page.locator(".host-row");
    await expect(hosts).toHaveCount(5);
    await expect(hosts.first()).toContainText("dev-server");
    await expect(page.locator(".host-row", { hasText: "build-01" })).toContainText("bastion 거쳐");
    // Per-host connection mode.
    await page.locator(".host-row", { hasText: "dev-server" }).getByRole("button", { name: "연결 방식" }).click();
    const m = page.getByRole("menu");
    await expect(m).toContainText("연결 방식");
    await m.getByRole("menuitemcheckbox").nth(2).click();
    await expect(page.locator(".host-row", { hasText: "dev-server" }).locator(".chip")).toBeVisible();
  });

  test("no hosts shows the config hint", async ({ page }) => {
    await open(page, "nohosts", { waitFor: "connect" });
    await expect(page.getByText("~/.ssh/config에 서버가 없습니다")).toBeVisible();
  });

  test("free-form target: validates, host key prompt, then picker", async ({ page }) => {
    await open(page, null);
    const input = page.getByRole("textbox", { name: "ssh 주소" });
    const go = page.getByRole("button", { name: "연결", exact: true });
    await input.fill("-oProxyCommand=x");
    await expect(go).toBeDisabled();
    await input.fill("dev@new-host.example.com:2222");
    await expect(go).toBeEnabled();
    await input.press("Enter");
    await expect(page.getByRole("status")).toContainText("연결하는 중");
    const d = dialog(page);
    await expect(d).toContainText("처음 보는 서버");
    await expect(d.locator(".fpr code")).toHaveText(/^SHA256:/);
    // Cancel is the default (focused) button.
    await expect(d.getByRole("button", { name: "취소" })).toBeFocused();
    await d.getByRole("button", { name: "연결" }).click();
    await expect(page.locator(".picker")).toBeVisible();
  });

  test("host key cancel shows the reason and a retry", async ({ page }) => {
    await open(page, "hostkey");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("new-host.example.com에 연결하지 못했습니다.");
    await expect(alert).toContainText("Host key verification failed");
    await expect(alert.getByRole("button", { name: "다시 시도" })).toBeVisible();
  });

  test("password prompt: reveal, wrong answer re-asks with a note, right one connects", async ({ page }) => {
    await open(page, "password");
    const d = dialog(page);
    await expect(d).toContainText("비밀번호");
    const input = d.locator("#prompt-input");
    await expect(input).toHaveAttribute("type", "password");
    await expect(d.getByRole("button", { name: "확인" })).toBeDisabled();
    await d.getByRole("button", { name: "보기" }).click();
    await expect(input).toHaveAttribute("type", "text");
    await input.fill("wrong");
    await input.press("Enter");
    await expect(dialog(page).getByRole("alert")).toHaveText("비밀번호가 맞지 않습니다. 다시 입력하세요.");
    await dialog(page).locator("#prompt-input").fill("secret");
    await dialog(page).getByRole("button", { name: "확인" }).click();
    await expect(page.locator(".picker")).toBeVisible();
  });

  test("OTP prompt: numeric field, non-6-digit re-asks, cancel stops without an error", async ({ page }) => {
    await open(page, "prompt");
    const input = dialog(page).locator("#prompt-input");
    await expect(dialog(page)).toContainText("인증 코드");
    await expect(input).toHaveAttribute("inputmode", "numeric");
    await expect(input).toHaveAttribute("autocomplete", "one-time-code");
    await input.fill("12");
    await input.press("Enter");
    await expect(dialog(page).getByRole("alert")).toContainText("코드가 맞지 않습니다");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.locator(".host-row").first()).toBeEnabled();
  });

  test("OTP prompt: right code connects", async ({ page }) => {
    await open(page, "prompt");
    await dialog(page).locator("#prompt-input").fill("123456");
    await dialog(page).getByRole("button", { name: "확인" }).click();
    await expect(page.locator(".picker")).toBeVisible();
  });

  test("key passphrase prompt", async ({ page }) => {
    await open(page, null);
    await page.getByRole("textbox", { name: "ssh 주소" }).fill("key@passphrase.example.com");
    await page.getByRole("textbox", { name: "ssh 주소" }).press("Enter");
    const d = dialog(page);
    await expect(d).toContainText("키 암호");
    await expect(d).toContainText("개인 키를 여는 암호입니다.");
    await d.locator("#prompt-input").fill("nope");
    await d.locator("#prompt-input").press("Enter");
    await expect(dialog(page).getByRole("alert")).toContainText("키 암호가 맞지 않습니다");
    await dialog(page).locator("#prompt-input").fill("correct horse");
    await dialog(page).locator("#prompt-input").press("Enter");
    await expect(page.locator(".picker")).toBeVisible();
  });

  test("login banner (notice) is dismissed with OK, then a yes/no question", async ({ page }) => {
    await open(page, null);
    await page.getByRole("textbox", { name: "ssh 주소" }).fill("dev@banner.example.com");
    await page.getByRole("textbox", { name: "ssh 주소" }).press("Enter");
    const d = dialog(page);
    await expect(d).toContainText("서버 안내");
    await expect(d.locator(".prompt-notice")).toContainText("Authorized use only.");
    await expect(d.locator("input")).toHaveCount(0);
    await d.getByRole("button", { name: "확인" }).click();
    await expect(dialog(page)).toContainText("Allow use of key");
    await dialog(page).getByRole("button", { name: "계속" }).click();
    await expect(page.locator(".picker")).toBeVisible();
  });

  test("yes/no question: cancel stops the connect", async ({ page }) => {
    await open(page, null);
    await page.getByRole("textbox", { name: "ssh 주소" }).fill("dev@banner.example.com");
    await page.getByRole("textbox", { name: "ssh 주소" }).press("Enter");
    await dialog(page).getByRole("button", { name: "확인" }).click();
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
  });

  test("upload state, then cancel during connect", async ({ page }) => {
    await open(page, "upload");
    await expect(page.getByRole("status")).toContainText("서버에 ratatosk를 올리는 중");
    await expect(page.getByRole("status")).toContainText("Linux x86_64");
    await page.getByRole("status").getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("status")).toHaveCount(0);
    await expect(page.locator(".host-row").first().locator("button.host")).toBeEnabled();
  });

  test("connection error shows headline, details and diagnostics", async ({ page }) => {
    await open(page, "error-connect");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("offline-box에 연결하지 못했습니다.", { timeout: 10_000 });
    await expect(alert).toContainText("주소와 포트를 확인하세요.");
    // ssh's own reason shows without a click; everything it wrote is under 자세히.
    await expect(alert.locator(".alert-last")).toContainText("Connection timed out");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert.locator(".err-pre")).toContainText("Connection timed out");
    await expect(alert.getByRole("button", { name: "진단 정보 복사" })).toBeVisible();
  });

  test("clicking a host connects and opens the picker; recent repos reconnect", async ({ page }) => {
    await open(page, null);
    await page.locator(".host-row", { hasText: "dev-server" }).locator("button.host").click();
    await expect(page.locator(".picker")).toBeVisible();
    // Open a repo so it becomes recent, then go back to a new tab.
    await page.locator(".picker").getByText("projects", { exact: true }).click();
    await page.locator(".picker").getByText("ratatosk", { exact: true }).dblclick();
    await waitRepo(page);
    await page.getByRole("button", { name: "새 탭" }).click();
    const recent = view(page).locator(".recent-row", { hasText: "ratatosk" });
    await expect(recent).toBeVisible();
    await expect(recent).toContainText("/home/dev/p");
    await recent.locator("button.host").click();
    await waitRepo(page);
    await expect(view(page).locator(".titlebar [role=tab]")).toHaveCount(2);
  });

  test("recent repo can be removed from the list", async ({ page }) => {
    await open(page, null, { storage: { "ratatosk.recent": [{ target: "dev-server", path: "~/projects/ratatosk", name: "ratatosk", branch: "main", at: Date.parse("2026-11-14T10:00:00Z") }] } });
    const recent = page.locator(".recent-row");
    await expect(recent).toHaveCount(1);
    await recent.getByRole("button", { name: "목록에서 빼기" }).click();
    await expect(recent).toHaveCount(0);
  });

  test("example repo opens without a server", async ({ page }) => {
    await open(page, null);
    await page.getByRole("button", { name: /예제 저장소로 둘러보기/ }).click();
    await waitRepo(page);
    await expect(page.getByRole("tab").first()).toContainText("ratatosk");
  });
});
