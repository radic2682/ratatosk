// AI commit messages against the mock provider (no network). `#demo=ai` starts with Anthropic set
// up and agreed to, `#demo=ai-ask` with the consent still pending, `main` with no provider.
// OpenAI-compatible providers take any model name, and the mock fails by name: "limit"
// (rate limit), "bad" (not found), "empty", "cut" (drops halfway), "slow" (time to press stop).
import type { Page } from "@playwright/test";
import { dialog, expect as baseExpect, open, test, view } from "./fixtures";

// Several suites run in parallel on one dev server: allow slow moments.
const expect = baseExpect.configure({ timeout: 12_000 });

const ANSWER_SUMMARY = "Keep the selected row in view after a fetch";
const summary = (page: Page) => view(page).getByRole("textbox", { name: "커밋 메시지" });
const desc = (page: Page) => view(page).getByRole("textbox", { name: "설명" });
const aiBtn = (page: Page) => view(page).locator(".crow").locator(".ai-btn, .ai-tip-wrap button").first();
const toast = (page: Page) => page.locator(".toast");

async function openAiSettings(page: Page) {
  await page.keyboard.press("Control+,");
  await dialog(page).locator('[data-id="ai"]').click();
}

/** Sets an OpenAI-compatible provider with the given model through the settings screen. */
async function useOpenAi(page: Page, model: string) {
  await openAiSettings(page);
  const d = dialog(page);
  await d.getByRole("button", { name: /^제공자:/ }).click();
  await page.getByRole("menu").last().getByText("OpenAI 호환 서버").click();
  // Each change is saved asynchronously: wait for it to show before the next one.
  await expect(d.getByRole("button", { name: "제공자: OpenAI 호환 서버" })).toBeVisible();
  await d.getByLabel("엔드포인트").fill("http://localhost:11434/v1");
  await d.getByLabel("엔드포인트").press("Enter");
  await expect(d.getByLabel("API 키 (선택)")).toBeEnabled();
  await d.getByLabel("모델", { exact: true }).fill(model);
  await d.getByLabel("모델", { exact: true }).press("Enter");
  await expect(d.getByRole("button", { name: "확인", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test.describe("generating a message", () => {
  test("streams into the commit box and stays editable; a toast says where it went", async ({ page }) => {
    await open(page, "ai");
    await expect(summary(page)).toHaveValue("");
    await aiBtn(page).click();
    await expect(summary(page)).toHaveValue(ANSWER_SUMMARY, { timeout: 10_000 });
    await expect(desc(page)).toHaveValue(/Anchor the scroll on the selected row\.\nNew commits above it no longer push it away\./);
    const t = toast(page).filter({ hasText: "메시지를 만들었습니다" });
    await expect(t).toContainText("고친 뒤 커밋하세요 · api.anthropic.com");
    // Nothing to restore: no "previous message" action.
    await expect(t.getByRole("button", { name: "이전 메시지로" })).toHaveCount(0);
    // Not committed by itself, and editable.
    await expect(view(page).locator(".cbtn")).toBeEnabled();
    await summary(page).fill("Edited by hand");
    await expect(summary(page)).toHaveValue("Edited by hand");
  });

  test("the text arrives piece by piece, and the button shows the busy state meanwhile", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "slow");
    await aiBtn(page).click();
    // Consent first (the endpoint is new).
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect(aiBtn(page)).toHaveAttribute("aria-busy", "true");
    await expect(aiBtn(page)).toHaveAttribute("data-tip", "멈추기");
    await expect.poll(async () => (await summary(page).inputValue()).length).toBeGreaterThan(0);
    const partial = await summary(page).inputValue();
    expect(partial.length).toBeLessThan(ANSWER_SUMMARY.length + 1);
    await aiBtn(page).click();
    await expect(aiBtn(page)).not.toHaveAttribute("aria-busy", "true");
  });

  test("stop puts the previous text back and says so", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "slow");
    await summary(page).fill("My own draft");
    await desc(page).fill("Draft body");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect.poll(async () => (await summary(page).inputValue()) !== "My own draft").toBe(true);
    await aiBtn(page).click();
    await expect(summary(page)).toHaveValue("My own draft");
    await expect(desc(page)).toHaveValue("Draft body");
    await expect(toast(page).filter({ hasText: "멈췄습니다." })).toBeVisible();
    await expect(aiBtn(page)).not.toHaveAttribute("aria-busy", "true");
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  test("a finished message offers the previous text; the action restores it", async ({ page }) => {
    await open(page, "ai");
    await summary(page).fill("Old summary");
    await desc(page).fill("Old body");
    await aiBtn(page).click();
    await expect(summary(page)).toHaveValue(ANSWER_SUMMARY, { timeout: 10_000 });
    const t = toast(page).filter({ hasText: "메시지를 만들었습니다" });
    await t.getByRole("button", { name: "이전 메시지로" }).click();
    await expect(summary(page)).toHaveValue("Old summary");
    await expect(desc(page)).toHaveValue("Old body");
  });

  test("nothing staged: the button is disabled and says why", async ({ page }) => {
    await open(page, "ai");
    await view(page).getByRole("button", { name: "모두 빼기" }).click();
    const wrap = view(page).locator(".ai-tip-wrap");
    await expect(wrap).toHaveAttribute("data-tip", "메시지 만들기 · 스테이징된 파일이 없습니다");
    await expect(wrap.getByRole("button")).toBeDisabled();
  });

  test("errors keep the old text and open the standard error dialog with a way to the settings", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "bad");
    await summary(page).fill("Keep me");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    const d = dialog(page);
    await expect(d).toContainText("메시지를 만들지 못했습니다");
    await expect(d).toContainText("The endpoint or model wasn't found.");
    await d.getByRole("button", { name: "자세히" }).click();
    await expect(d).toContainText("HTTP 404: model 'bad' not found");
    await expect(summary(page)).toHaveValue("Keep me");
    await d.getByRole("button", { name: "AI 설정 열기" }).click();
    await expect(dialog(page).locator('[data-id="ai"]')).toHaveAttribute("aria-selected", "true");
  });

  test("a rate limit says when to try again", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "limit");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect(dialog(page)).toContainText("Too many requests. 30초 뒤에 다시 시도하세요.");
    await expect(dialog(page).getByRole("button", { name: "AI 설정 열기" })).toHaveCount(0);
  });

  test("a connection lost halfway restores the box", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "cut");
    await summary(page).fill("Before");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect(dialog(page)).toContainText("The connection was lost.");
    await expect(summary(page)).toHaveValue("Before");
    await expect(desc(page)).toHaveValue("");
  });

  test("an empty answer is reported, not written", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "empty");
    await summary(page).fill("Before");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect(dialog(page)).toContainText("모델이 빈 답을 보냈습니다. 다시 시도하세요.");
    await expect(summary(page)).toHaveValue("Before");
  });

  test("no provider: the button leads to the AI settings and sends nothing", async ({ page }) => {
    await open(page, "main");
    await expect(aiBtn(page)).toHaveAttribute("data-tip", /설정의 AI에서 제공자를 고르면 쓸 수 있습니다/);
    await aiBtn(page).click();
    await expect(dialog(page).locator('[data-id="ai"]')).toHaveAttribute("aria-selected", "true");
    await expect(summary(page)).toHaveValue("Tune graph scroll buffer");
  });

  test("the example repository stays off until a provider is set", async ({ page }) => {
    await open(page, "example");
    const wrap = view(page).locator(".ai-tip-wrap");
    await expect(wrap).toHaveAttribute("data-tip", /예제 저장소에서는 AI 제공자를 설정해야 쓸 수 있습니다/);
    await expect(wrap.getByRole("button")).toBeDisabled();
  });
});

test.describe("consent", () => {
  test("asks what goes where; cancel sends nothing", async ({ page }) => {
    await open(page, "ai-ask");
    await aiBtn(page).click();
    const d = dialog(page);
    await expect(d).toContainText("AI에 보낼 내용");
    await expect(d).toContainText("api.anthropic.com에 있는 claude-haiku-5-5 모델에 아래 내용을 보냅니다.");
    await expect(d).toContainText("스테이징한 파일 목록 2개");
    await expect(d).toContainText(/스테이징한 변경 내용 \d+ KB/);
    await expect(d).toContainText("이 브랜치의 최근 커밋 제목");
    await expect(d).toContainText("브랜치 이름");
    await expect(d).toContainText("바이너리와 LFS 파일의 내용은 보내지 않고");
    await expect(d.getByRole("button", { name: "보내기" })).toBeFocused();
    await d.getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(summary(page)).toHaveValue("");
    await expect(aiBtn(page)).not.toHaveAttribute("aria-busy", "true");
  });

  test("Esc cancels as well", async ({ page }) => {
    await open(page, "ai-ask");
    await aiBtn(page).click();
    await expect(dialog(page)).toContainText("AI에 보낼 내용");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(summary(page)).toHaveValue("");
  });

  test("sending writes the message, and the question is not asked again", async ({ page }) => {
    await open(page, "ai-ask");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect(summary(page)).toHaveValue(ANSWER_SUMMARY, { timeout: 10_000 });
    await expect(toast(page).filter({ hasText: "메시지를 만들었습니다" })).toBeVisible();
    await expect(aiBtn(page)).not.toHaveAttribute("aria-busy", "true");
    await summary(page).fill("");
    await aiBtn(page).click();
    await expect(summary(page)).toHaveValue(ANSWER_SUMMARY, { timeout: 10_000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("the consent dialog has a way to the settings", async ({ page }) => {
    await open(page, "ai-ask");
    await aiBtn(page).click();
    await dialog(page).getByRole("button", { name: "AI 설정" }).click();
    await expect(dialog(page).locator('[data-id="ai"]')).toHaveAttribute("aria-selected", "true");
  });

  test("'always confirm' asks every time", async ({ page }) => {
    await open(page, "ai");
    await openAiSettings(page);
    const sw = dialog(page).getByRole("switch", { name: "보내기 전에 항상 확인" });
    await sw.click();
    await expect(sw).toBeChecked();
    await page.keyboard.press("Escape");
    await aiBtn(page).click();
    await expect(dialog(page)).toContainText("AI에 보낼 내용");
    await dialog(page).getByRole("button", { name: "보내기" }).click();
    await expect(summary(page)).toHaveValue(ANSWER_SUMMARY, { timeout: 10_000 });
    await expect(toast(page).filter({ hasText: "메시지를 만들었습니다" })).toBeVisible();
    await expect(aiBtn(page)).not.toHaveAttribute("aria-busy", "true");
    await aiBtn(page).click();
    await expect(dialog(page)).toContainText("AI에 보낼 내용");
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });

  test("changing the endpoint asks again", async ({ page }) => {
    await open(page, "ai");
    await useOpenAi(page, "llama3.2");
    await aiBtn(page).click();
    await expect(dialog(page)).toContainText("localhost:11434에 있는 llama3.2 모델에");
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });
});

test.describe("settings", () => {
  test("off by default: the explanation, and only the provider choice", async ({ page }) => {
    await open(page, "main");
    await openAiSettings(page);
    const d = dialog(page);
    await expect(d).toContainText("켜기 전에는 이 기능이 네트워크를 쓰지 않고");
    await expect(d.getByRole("button", { name: "제공자: 끄기" })).toBeVisible();
    await expect(d.getByLabel("엔드포인트")).toHaveCount(0);
    await expect(d.getByRole("textbox", { name: /API 키/ })).toHaveCount(0);
  });

  test("the provider is a custom select with three choices", async ({ page }) => {
    await open(page, "main");
    await openAiSettings(page);
    const d = dialog(page);
    await expect(d.locator("select")).toHaveCount(0);
    await d.getByRole("button", { name: /^제공자:/ }).click();
    const m = page.getByRole("menu").last();
    await expect(m).toContainText("끄기");
    await expect(m).toContainText("Anthropic");
    await expect(m).toContainText("OpenAI 호환 서버");
    await m.getByText("Anthropic", { exact: true }).click();
    await expect(d.getByLabel("엔드포인트")).toHaveAttribute("placeholder", "https://api.anthropic.com");
    await expect(d.getByRole("button", { name: "모델: claude-haiku-5-5" })).toBeVisible();
    await expect(d).toContainText("빠르고 저렴합니다. 기본값입니다.");
    await d.getByRole("button", { name: /^모델:/ }).click();
    await page.getByRole("menu").last().getByText("claude-opus-5-5", { exact: true }).click();
    await expect(d.getByRole("button", { name: "모델: claude-opus-5-5" })).toBeVisible();
    await expect(d).toContainText("가장 꼼꼼하고 가장 비쌉니다.");
  });

  test("key: saved without ever being shown again, replaceable and removable; the test needs it", async ({ page }) => {
    await open(page, "main");
    await openAiSettings(page);
    const d = dialog(page);
    await d.getByRole("button", { name: /^제공자:/ }).click();
    await page.getByRole("menu").last().getByText("Anthropic", { exact: true }).click();
    const test = d.getByRole("button", { name: "확인", exact: true });
    await expect(test).toBeDisabled();
    const key = d.getByLabel("API 키");
    await expect(key).toHaveAttribute("type", "password");
    await expect(d.getByRole("button", { name: "저장", exact: true })).toBeDisabled();
    await key.fill("sk-secret-value");
    await d.getByRole("button", { name: "키 보기" }).click();
    await expect(key).toHaveAttribute("type", "text");
    await d.getByRole("button", { name: "저장", exact: true }).click();
    await expect(toast(page).filter({ hasText: "키를 저장했습니다" })).toBeVisible();
    await expect(d.locator(".ai-saved")).toHaveText("저장됨");
    expect(await page.evaluate(() => document.body.innerText.includes("sk-secret-value") || document.body.innerHTML.includes("sk-secret-value"))).toBe(false);
    await expect(test).toBeEnabled();
    await test.click();
    await expect(d).toContainText("답을 받았습니다. 쓸 수 있습니다.");
    // Replace, cancel, remove.
    await d.getByRole("button", { name: "바꾸기" }).click();
    await d.getByRole("button", { name: "취소", exact: true }).click();
    await expect(d.locator(".ai-saved")).toBeVisible();
    await d.getByRole("button", { name: "지우기" }).click();
    await expect(toast(page).filter({ hasText: "키를 지웠습니다" })).toBeVisible();
    await expect(d.getByLabel("API 키")).toBeVisible();
    await expect(test).toBeDisabled();
  });

  test("the connection test reports a failure with the server's text under 자세히", async ({ page }) => {
    await open(page, "main");
    await openAiSettings(page);
    const d = dialog(page);
    await d.getByRole("button", { name: /^제공자:/ }).click();
    await page.getByRole("menu").last().getByText("OpenAI 호환 서버").click();
    await expect(d.getByRole("button", { name: "제공자: OpenAI 호환 서버" })).toBeVisible();
    await d.getByLabel("엔드포인트").fill("http://localhost:11434/v1");
    await d.getByLabel("엔드포인트").press("Enter");
    await expect(d.getByLabel("API 키 (선택)")).toBeEnabled();
    await d.getByLabel("모델", { exact: true }).fill("bad");
    await d.getByLabel("모델", { exact: true }).press("Enter");
    await expect(d.getByRole("button", { name: "확인", exact: true })).toBeEnabled();
    // The key is optional for this kind of server.
    await expect(d).toContainText("API 키 (선택)");
    await d.getByRole("button", { name: "확인", exact: true }).click();
    await expect(d).toContainText("The endpoint or model wasn't found.");
    await d.getByRole("button", { name: "자세히" }).click();
    await expect(d).toContainText("HTTP 404: model 'bad' not found");
  });

  test("endpoint validation: bad scheme refused, plain http to a LAN host warned about", async ({ page }) => {
    await open(page, "main");
    await openAiSettings(page);
    const d = dialog(page);
    await d.getByRole("button", { name: /^제공자:/ }).click();
    await page.getByRole("menu").last().getByText("OpenAI 호환 서버").click();
    const ep = d.getByLabel("엔드포인트");
    await ep.fill("ftp://example.com");
    await expect(d.locator(".field-hint.bad")).toContainText("https://로 시작하는 주소를 넣으세요");
    await ep.fill("https://user:pw@example.com/v1");
    await expect(d.locator(".field-hint.bad")).toBeVisible();
    await ep.fill("http://192.168.1.20:8080/v1");
    await ep.press("Enter");
    await expect(d.getByRole("note")).toContainText("http 주소라 키와 변경 내용이 암호화되지 않은 채");
    await ep.fill("http://localhost:11434/v1");
    await ep.press("Enter");
    await expect(d.getByRole("note")).toHaveCount(0);
  });

  test("turning the provider off again hides the rest and disables the commit-box button's action", async ({ page }) => {
    await open(page, "ai");
    await openAiSettings(page);
    const d = dialog(page);
    await d.getByRole("button", { name: /^제공자:/ }).click();
    await page.getByRole("menu").last().getByText("끄기", { exact: true }).click();
    await expect(d.getByLabel("엔드포인트")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(aiBtn(page)).toHaveAttribute("data-tip", /설정의 AI에서 제공자를 고르면/);
  });
});
