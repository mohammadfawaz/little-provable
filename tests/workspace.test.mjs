import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";

const repo = "https://github.com/team/compiler";
const pulls = [
  { title: "Updated PR", myReview: "COMMENTED", reReview: true },
  {
    title: "Already approved",
    decision: "APPROVED",
    myReview: "COMMENTED",
    reReview: true,
  },
  { title: "My change", author: "Tester" },
  { title: "Work in progress", draft: true },
  { title: "Another change" },
].map((fields, i) => ({
  number: i + 1,
  url: repo + "/pull/" + (i + 1),
  author: "developer",
  draft: false,
  checks: "SUCCESS",
  head: "a".repeat(40),
  updatedAt: "2026-12-16T10:00:00Z",
  ...fields,
}));

async function workspace(t, repositoryPulls = pulls, merged = []) {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  t.after(() => assert.deepEqual(errors, []));
  const jobs = [];
  const calls = [];
  const ciReads = new Set();
  let settings = {
    name: "Little Provable",
    repositories: ["team/compiler"],
    linear: { workspace: "example-workspace", team: "DEV" },
    reviewOrganization: "",
  };
  await page.route("**/*", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const reply = (json) => route.fulfill({ json });
    switch (path) {
      case "/api/town":
        return reply({
          user: "tester",
          workspace: settings,
          reviews: [],
          repos: [
            {
              name: "compiler",
              fullName: "team/compiler",
              url: repo,
              prs: repositoryPulls,
              issues: [],
              merged,
            },
          ],
        });
      case "/api/workspace":
        settings = request.postDataJSON();
        return reply(settings);
      case "/api/connections":
        return reply({
          github: { state: "connected", account: "tester" },
          codex: { state: "unavailable" },
        });
      case "/api/meeting":
        return reply({ saved: false });
      case "/api/agents":
        return reply(jobs);
      case "/api/live-agents":
        return reply([]);
      case "/api/protocol":
        return reply({ issues: [] });
      case "/api/pr-ci":
        const pullUrl = new URL(request.url()).searchParams.get("url");
        const seen = ciReads.has(pullUrl);
        ciReads.add(pullUrl);
        return reply({ ci: seen ? "FAILURE" : "SUCCESS" });
      case "/api/diff":
        return reply({
          sha: pulls[0].head,
          base: "base",
          total: 1,
          changes: [
            {
              filename: "demo.ts",
              status: "modified",
              additions: 1,
              deletions: 1,
              patch: "@@ -1 +1 @@\n-old\n+new",
            },
          ],
        });
      case "/api/codex": {
        const { action, url, start, refresh } = request.postDataJSON();
        calls.push(action);
        if (action === "chat-history") return reply([]);
        if (action === "summary") return reply({ text: "Example summary", sha: pulls[0].head });
        if (action === "status")
          return reply({ job: jobs.find((job) => job.url === url) ?? null });
        if (action === "review-actions")
          return reply({ ci: "SUCCESS", canMerge: false, runs: [] });
        if (action === "calendar-agenda")
          return reply({
            events: [
              {
                title: "Standup",
                id: "event-1",
                hasNotes: true,
                start,
                meetingLink: "https://meet.google.com/example",
              },
            ],
          });
        if (action === "gmail-inbox")
          return reply({
            messages: [
              {
                unread: !refresh,
                subject: refresh ? "Refreshed" : "Preloaded",
                sender: "Sample",
              },
            ],
          });
        errors.push(action);
        return route.abort();
      }
      default:
        if (path.startsWith("/api/")) errors.push(path);
        return route.fulfill({
          path: path === "/" ? "index.html" : path.slice(1),
        });
    }
  });
  await page.goto("https://workspace.test/");
  await page.locator(".pending-reviews").waitFor();
  return { page, jobs, calls };
}

test("Chats keep separate drafts and model choices while replies arrive", async (t) => {
  const { page } = await workspace(t);
  const replies = [];
  await page.route("**/api/codex", async (route) => {
    const { action, id, question, model, effort } = route.request().postDataJSON();
    if (action === "chat-models") return route.fulfill({ json: [
      { id: "default", label: "CLI default", efforts: ["default"] },
      { id: "test-model", label: "Test model", efforts: ["low", "medium"] },
    ] });
    if (action === "chat-history") return route.fulfill({ json: [] });
    if (action !== "chat-send") return route.fallback();
    replies.push({ model, effort, finish: () => route.fulfill({ json: {
      id, pending: false, messages: [{ role: "user", text: question }, { role: "assistant", text: question + " reply" }],
    } }) });
  });
  await page.locator("#view-mode").click();
  await page.locator("#terminal-chats").click();
  const current = page.locator(".chat-thread:visible");
  const input = current.locator("textarea");
  await current.locator("summary").first().click();
  await current.getByText("Test model", { exact: true }).click();
  await current.locator("summary").last().click();
  await current.getByText("Low", { exact: true }).click();
  await input.fill("First");
  await input.press("Enter");
  await input.fill("Unsent draft");
  await page.locator(".new-chat").click();
  await input.fill("Second");
  await input.press("Enter");
  await page.locator(".chat-list").getByText("First").click();
  assert.equal(await input.inputValue(), "Unsent draft");
  assert.deepEqual(replies.map(({ model, effort }) => [model, effort]), [
    ["test-model", "low"], ["default", "default"],
  ]);
  await replies[1].finish();
  await replies[0].finish();
  await current.getByText("First reply").waitFor();
  await page.locator("#terminal-home").click();
  await page.locator("#terminal-chats").click();
  await page.locator(".chat-list").getByText("Second").click();
  await current.getByText("Second reply").waitFor();
});

test("Workspace setup saves the repository list and shows connection status", async (t) => {
  const { page: p } = await workspace(t);
  await p.locator("#preferences").evaluate((menu) => menu.showPopover());
  await p.getByRole("button", { name: "Workspace settings" }).click();
  await p.getByLabel("Workspace name").fill("Engineering");
  await p.getByRole("button", { name: "Add repository" }).click();
  await p.getByLabel("GitHub repository").last().fill("team/docs");
  await p.getByRole("button", { name: "Remove" }).first().click();
  await p.getByText("Project options", { exact: true }).click();
  await p.getByLabel("Display name (optional)").fill("Documentation");
  const saved = p.waitForRequest((request) => new URL(request.url()).pathname === "/api/workspace");
  await p.getByRole("button", { name: "Save workspace" }).click();
  const config = (await saved).postDataJSON();
  assert.deepEqual(config.repositories, ["team/docs"]);
  assert.deepEqual(config.projectNames, { "team/docs": "Documentation" });
  await p.waitForFunction(() => document.title === "Engineering");
  await p.locator("#preferences").evaluate((menu) => menu.showPopover());
  await p.getByRole("button", { name: "Connections", exact: true }).click();
  await p.locator(".connection").getByText("@tester").waitFor();
  await p.locator(".connection").getByText("codex login").waitFor();
});

test("Review counts, filters and inline actions agree across views", async (t) => {
  const { page: p, jobs, calls } = await workspace(t);
  assert.equal(await p.locator("#review-office, #inbox").count(), 0);
  const bell = p.locator("#terminal-attention");
  await bell.getByText("2").waitFor();
  await p.keyboard.press("i");
  await p.getByRole("button", { name: "Needs my attention 2", pressed: true }).waitFor();
  await p.keyboard.press("Escape");
  const count = p.locator(".pending-reviews");
  assert.equal(await count.innerText(), "2");
  await p.locator("#view-mode").click();
  await p.locator(".workspace-header").getByRole("button", { name: /Review inbox · 2 PRs/ }).click();
  await p.getByText("All repository PRs 4").click();
  const badges = p.locator(
    ".review-badges :is(.approved, .needs-review, .again)",
  );
  const styles = await badges.evaluateAll((nodes) =>
    nodes.map((node) => ({
      icon: getComputedStyle(node, "::before").content,
      color: getComputedStyle(node).color,
    })),
  );
  assert.equal(styles.length, 3);
  assert.ok(styles.every(({ icon }) => icon !== "none"));
  assert.equal(new Set(styles.map(({ icon }) => icon)).size, 3);
  assert.equal(new Set(styles.map(({ color }) => color)).size, 3);
  const filter = p.getByLabel("Filter by review status");
  await filter.selectOption("again");
  assert.equal(await p.locator(".pull-row").count(), 1);
  await filter.selectOption("hide");
  assert.equal(await p.getByText("Already approved").count(), 0);
  await p.locator("#body").getByText("Needs my attention 2").click();
  await p.getByLabel("Search by title, author or number").fill("Updated");
  const githubLink = p.locator(".pull-row").getByRole("link", { name: "Updated PR" });
  assert.equal(await githubLink.getAttribute("href"), pulls[0].url);
  assert.equal(await githubLink.getAttribute("target"), "_blank");
  const rowAuthor = p.locator(".pull-row").getByRole("link", { name: "@developer" });
  assert.equal(await rowAuthor.getAttribute("href"), "https://github.com/developer");
  const row = p.locator(".pull-row");
  assert.equal(await row.getByText("Open PR on GitHub").count(), 0);
  const badgeBox = await row.locator(".review-badges").boundingBox();
  const authorBox = await rowAuthor.boundingBox();
  assert.ok(authorBox.y < badgeBox.y + badgeBox.height && badgeBox.y < authorBox.y + authorBox.height);
  assert.ok(badgeBox.x > authorBox.x + authorBox.width);
  await row.getByRole("button", { name: "Review", exact: true }).click();
  await row.getByText("Review & publish").waitFor();
  assert.equal(await row.locator(".inline-review").isVisible(), false);
  await row.getByText("Cancel", { exact: true }).click();
  assert.ok(!calls.includes("review"));
  assert.equal(await p.getByLabel("Search by title, author or number").inputValue(), "Updated");
  const ci = row.locator(".inline-ci");
  await ci.getByText("CI passed").waitFor();
  await ci.getByRole("button", { name: "Sync CI status" }).click();
  await ci.getByText("CI failed").waitFor();
  assert.equal(await p.locator("#dialog-ci .ci-status").count(), 0);
  await p.getByText("View diff").click();
  await p.locator(".diff-files .addition").waitFor();
  assert.equal(await p.locator(".diff-viewer").getByRole("link", { name: "Open PR on GitHub" }).getAttribute("href"), pulls[0].url);
  await p.keyboard.press("Escape");
  jobs.push({
    id: "done",
    kind: "Review",
    url: pulls[0].url,
    sha: pulls[0].head,
    running: false,
    message: "Done",
    review: { outcome: "blocked", summary: "Existing feedback" },
  });
  await p.waitForFunction(
    () =>
      document.querySelector("#terminal-attention-count").textContent === "1",
  );
  assert.equal(await ci.getByRole("button").count(), 0);
  await p.locator("#body").getByText("Needs my attention 1").waitFor();
  assert.equal(await p.locator(".pull-row").count(), 0);
  await p.getByLabel("Search by title, author or number").fill("");
  await p.getByText("Another change").waitFor();
  jobs.push({ ...jobs[0], id: "second", url: pulls[4].url });
  await p.locator("#body").getByText("Needs my attention 0").waitFor();
  assert.equal(await p.locator(".pull-row").count(), 0);
  await p.keyboard.press("Escape");
  await p.locator("#view-mode").click();
  assert.equal(await count.innerText(), "0");
  assert.ok(!calls.includes("summary"));
});

test("A comment review clears attention until the pull request gets a new commit", async (t) => {
  const reviewed = { ...pulls[0], decision: "REVIEW_REQUIRED", myReview: null, reReview: false };
  const { page } = await workspace(t, [reviewed, pulls[4]]);
  const panel = page.locator("#body");
  const row = panel.locator(".pull-row").filter({ hasText: reviewed.title });

  await page.locator("#terminal-attention").click();
  await panel.getByRole("button", { name: "Needs my attention 2" }).click();
  await row.getByText("Review required", { exact: true }).waitFor();
  await page.getByLabel("Filter by review status").selectOption({ label: "Review required" });
  assert.equal(await panel.locator(".pull-row").count(), 1);

  reviewed.myReview = "COMMENTED";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await panel.getByRole("button", { name: "Needs my attention 1" }).waitFor();
  assert.equal(await row.count(), 0);

  await panel.getByRole("button", { name: "All repository PRs 2" }).click();
  await row.getByText("Reviewed by you", { exact: true }).waitFor();
  assert.equal(await row.getByRole("button", { name: "Review", exact: true }).count(), 0);
  assert.equal(await row.getByText("Review required", { exact: true }).count(), 0);
  await page.getByLabel("Filter by review status").selectOption({ label: "Review required" });
  assert.equal(await panel.locator(".pull-row").count(), 0);

  reviewed.head = "b".repeat(40);
  reviewed.reReview = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await panel.getByRole("button", { name: "Needs my attention 2" }).click();
  await row.getByText("Re-review · new commits", { exact: true }).waitFor();
  await row.getByRole("button", {name: "Review", exact: true}).waitFor();
});

test("Completed local and GitHub reviews share the Reviewed by you badge and filter", async (t) => {
  const reviewed = { ...pulls[0], myReview: "COMMENTED", reReview: false, decision: "REVIEW_REQUIRED" };
  const earlier = { ...pulls[0], number: 8, url: repo + "/pull/8", title: "Earlier comment" };
  const prs = [reviewed, earlier, pulls[4]];
  const { page, jobs } = await workspace(t, prs);
  for (const pr of prs) {
    jobs.push({
      id: "done-" + pr.number,
      kind: "Review",
      url: pr.url,
      sha: pr.head,
      running: false,
      message: "Done",
      review: { outcome: "blocked", summary: "Existing feedback" },
    });
  }
  await page.locator("#terminal-attention").click();
  await page.getByRole("button", { name: "All repository PRs 3", exact: true }).click();
  const rows = page.locator(".pull-row");
  await rows.filter({ hasText: pulls[4].title }).getByText("Reviewed by you", { exact: true }).waitFor();
  await page.getByLabel("Filter by review status").selectOption("mine");
  assert.equal(await rows.count(), 3);
  await rows.filter({ hasText: earlier.title }).getByText("Reviewed by you", { exact: true }).waitFor();
  const row = rows.filter({ hasText: reviewed.title });
  assert.equal(await row.locator(".review-badges").innerText(), "Reviewed by you");
});

test("Own pull requests appear in follow-ups when they need work", async (t) => {
  const ownPulls = [
    { ...pulls[2], title: "My requested changes", reviewRequested: true, decision: "CHANGES_REQUESTED" },
    { ...pulls[2], number: 6, url: repo + "/pull/6", title: "My failed checks", checks: "FAILURE" },
    { ...pulls[2], number: 7, url: repo + "/pull/7", title: "My merge conflict", conflict: true },
    { ...pulls[2], number: 8, url: repo + "/pull/8", title: "My clean PR", decision: "REVIEW_REQUIRED" },
  ];
  const { page } = await workspace(t, [...ownPulls, pulls[4]]);
  const panel = page.locator("#body");
  const rows = panel.locator(".pull-row");
  await page.locator("#terminal-attention").click();
  await panel.getByRole("button", { name: "Requested 0", exact: true }).click();
  assert.equal(await rows.count(), 0);

  await panel.getByRole("button", { name: "Needs my attention 1", exact: true }).click();
  assert.equal(await rows.count(), 1);
  await rows.getByText("Another change").waitFor();

  await panel.getByRole("button", { name: "My follow-ups 3", exact: true }).click();
  assert.equal(await rows.count(), 3);
  for (const pr of ownPulls.slice(0, 3)) await rows.getByText(pr.title).waitFor();

  await panel.getByRole("button", { name: "All repository PRs 5", exact: true }).click();
  assert.equal(await rows.count(), 1);
  await rows.getByText("Another change").waitFor();
  await panel.getByRole("button", { name: "Show my PRs (4)" }).click();
  assert.equal(await rows.count(), 5);
  await rows.filter({ hasText: "My clean PR" }).getByText("Awaiting review", { exact: true }).waitFor();
});

test("A project with only my PRs lets me show and hide them", async (t) => {
  const { page } = await workspace(t, [pulls[2]]);
  await page.keyboard.press("1");
  await page.getByText("No open pull requests from other authors.").waitFor();
  const toggle = page.getByRole("button", { name: "Show my PRs (1)" });
  await toggle.click();
  await page.locator(".pull-row").getByText("My change", { exact: true }).waitFor();
  await toggle.click();
  assert.equal(await page.locator(".pull-row").count(), 0);
});

test("A verified approval appears while GitHub still returns an older review", async (t) => {
  const reviewed = { ...pulls[0], decision: "REVIEW_REQUIRED" };
  const { page, jobs } = await workspace(t, [reviewed, pulls[4]]);
  const inbox = page.locator("#body");
  const row = inbox.locator(".pull-row").filter({ hasText: reviewed.title });

  await page.locator("#terminal-attention").click();
  await inbox.getByRole("button", { name: "All repository PRs 2" }).click();
  await row.getByText("Re-review · new commits", { exact: true }).waitFor();
  const job = {
    id: "approval",
    kind: "Review",
    url: reviewed.url,
    sha: reviewed.head,
    running: false,
    link: reviewed.url + "#pullrequestreview-123",
    message: "Approved on GitHub.",
    review: { outcome: "approved", summary: "Verified review" },
  };
  jobs.push(job);
  await row.getByText("Approved by you", { exact: true }).waitFor();
  assert.equal(await row.getByText("Review required", { exact: true }).count(), 0);
  await row.getByText("View review", { exact: true }).click();
  await inbox.getByText("Verified review", { exact: true }).waitFor();
  const published = inbox.getByRole("link", { name: "Approved by you", exact: true });
  assert.equal(await published.getAttribute("href"), job.link);
  assert.equal(await inbox.getByText("Approved on GitHub").count(), 0);
  assert.equal(await inbox.locator('a[href*="#pullrequestreview-"]').count(), 1);
  assert.equal(await row.getByRole("button", { name: "Sync CI status" }).locator("svg").count(), 2);
  await row.getByText("Hide review", { exact: true }).click();

  reviewed.myReview = "DISMISSED";
  reviewed.dismissedReview = job.link;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await row.getByText("Re-review · dismissed", { exact: true }).waitFor();
  assert.equal(await row.getByText("Approved by you", { exact: true }).count(), 0);
});

test("Both modes reuse Google data and fit a phone screen", async (t) => {
  const { page: p, calls } = await workspace(t);
  await p.setViewportSize({ width: 375, height: 812 });
  for (const terminal of [false, true]) {
    if (terminal) await p.getByRole("button", { name: "Little Provable" }).click();
    const date = p.locator(terminal ? "#home-date" : "#town #village-date");
    await date.waitFor();
    assert.ok(await date.getAttribute("aria-label"));
    assert.ok(await date.locator(".clock-day").textContent());
    const clocks = p.locator(terminal ? "#home-clocks" : "#town #village-clocks");
    await clocks.waitFor();
    assert.equal(await clocks.locator("time").count(), 5);
    assert.ok(await clocks.locator("time").evaluateAll((times) => times.every((time) => {
      const bounds = time.getBoundingClientRect();
      const face = time.querySelector(".clock-face");
      return bounds.left >= 0 && bounds.right <= innerWidth && face.style.getPropertyValue("--minute-angle").endsWith("deg");
    })));
    const faces = clocks.locator(".clock-face");
    assert.equal((await faces.first().boundingBox()).width, terminal ? 42 : 38);
    if (!terminal) {
      const first = await faces.first().boundingBox();
      const last = await faces.last().boundingBox();
      assert.ok(first.x > 375 / 2 && last.x === first.x && last.y > first.y);
    }
    await p.keyboard.press("c");
    assert.equal(
      await p.getByText(/Join Google Meet/).getAttribute("href"),
      "https://meet.google.com/example",
    );
    await p.keyboard.press("Escape");
    await p.keyboard.press("g");
    assert.equal(await p.getByText("Preloaded").evaluate(el => getComputedStyle(el).fontWeight), "700");
    assert.ok(
      await p.evaluate(
        () =>
          document.querySelector("#body").scrollWidth <=
            document.querySelector("#body").clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    if (terminal) {
      await p.locator("#dialog-sync").getByRole("button", { name: "Sync inbox" }).click();
      assert.equal(await p.getByText("Refreshed").evaluate(el => getComputedStyle(el).fontWeight), "400");
    }
    await p.keyboard.press("Escape");
  }
  assert.equal(calls.filter((a) => a === "calendar-agenda").length, 1);
  assert.equal(calls.filter((a) => a === "gmail-inbox").length, 2);
});

test("A dismissed review returns to the queue and a running review opens the agent panel", async (t) => {
  const link = pulls[4].url + "#pullrequestreview-99";
  const { page: p, jobs } = await workspace(t);
  const job = {
    id: "dismissed",
    kind: "Review",
    title: pulls[4].title,
    url: pulls[4].url,
    sha: pulls[4].head,
    link,
    running: false,
    message: "Approval verified.",
    review: { outcome: "approved", summary: "Done" },
  };
  jobs.push(job);
  await p.route("**/api/town*", (r) =>
    r.fulfill({
      json: {
        user: "tester",
        reviews: [],
        repos: [
          {
            name: "compiler",
            fullName: "team/compiler",
            url: repo,
            prs: [
              {
                ...pulls[4],
                myReview: "DISMISSED",
                reReview: true,
                dismissedReview: link,
              },
            ],
            issues: [],
            merged: [],
          },
        ],
      },
    }),
  );
  await p.reload();
  await p.locator("#view-mode").click();
  await p.locator("#terminal-attention").click();
  await p.getByText("Re-review · dismissed").waitFor();
  await p.getByRole("button", { name: "Review", exact: true }).click();
  await p.getByText("Review & publish").waitFor();
  assert.equal(await p.getByText("No action needed").count(), 0);
  await p.keyboard.press("Escape");
  jobs.unshift({
    ...job,
    id: "running",
    running: true,
    link: undefined,
    message: "Working",
  });
  await p.locator("#terminal-attention").click();
  await p.locator(".pull-row").filter({hasText: "Another change"}).getByRole("button", { name: /^Review(ing…)?$/ }).click();
  await p.getByRole("heading", { name: "Running agents" }).waitFor();
});

test("Calendar imports without pasting and retains saved links in both views", async (t) => {
  const { page: p } = await workspace(t);
  const saved = [];
  const uri = "obsidian://open?vault=Example&file=Standup.md";
  await p.route("**/api/meeting", (r) => {
    const body = r.request().postDataJSON();
    if (body.action === "find")
      return r.fulfill({
        json: { saved: saved.length === 2, uri, sourceKind: "transcript" },
      });
    saved.push(body);
    if (saved.length === 1)
      return r.fulfill({ status: 400, json: { error: "Try again" } });
    return r.fulfill({ json: { saved: true, uri, path: "Standup.md" } });
  });
  await p.setViewportSize({ width: 375, height: 812 });
  await p.keyboard.press("c");
  const trigger = p.getByRole("button", { name: "Save to Obsidian · Standup" });
  await trigger.click();
  await p.getByText("Try again").waitFor();
  await trigger.click();
  await p.locator(".meeting-saved").waitFor();
  assert.equal(saved[1].action, "import");
  assert.equal(saved[1].id, "event-1");
  assert.equal(saved[1].transcript, undefined);
  assert.equal(await p.locator("#body textarea").count(), 0);
  await p.keyboard.press("Escape");
  await p.locator("#view-mode").click();
  await p.keyboard.press("c");
  const savedLink = p.locator(".calendar-event .meeting-saved");
  await savedLink.waitFor();
  assert.equal(await savedLink.getAttribute("href"), uri);
  assert.equal(await trigger.count(), 0);
  await p.reload();
  await p.keyboard.press("c");
  await savedLink.waitFor();
  assert.equal(await trigger.count(), 0);
  assert.equal(await p.locator("#body textarea").count(), 0);
  assert.equal(saved.length, 2);
});

test("Calendar offers saving only for verified meeting content", async (t) => {
  const { page: p } = await workspace(t);
  const checks = [];
  await p.route("**/api/codex", (r) =>
    r.fulfill({
      json: {
        events: [
          "Work location · Home",
          "No attachment",
          "Empty doc",
          "Real notes",
          "Already saved",
        ].map((title, i) => ({
          id: String(i),
          title,
          workingLocation: i === 0,
          hasNotes: i === 2 || i === 3,
          allDay: true,
          start: "2026-12-16",
          end: "2026-12-17",
        })),
      },
    }),
  );
  await p.route("**/api/meeting", (r) => {
    const { title, id } = r.request().postDataJSON();
    checks.push(title);
    return r.fulfill({
      json: {
        saved: title === "Already saved",
        uri: "obsidian://open?vault=Example",
        path: "test.md",
        sourceKind: id === "3" ? "notes" : undefined,
      },
    });
  });
  await p.keyboard.press("c");
  await p.locator("#dialog-sync").getByRole("button", { name: "Sync agenda" }).click();
  await p.locator(".meeting-saved").waitFor();
  await p
    .getByRole("button", { name: "Save to Obsidian · Real notes" })
    .waitFor();
  assert.equal(await p.locator("button.meeting-transcript:visible").count(), 1);
  assert.ok(!checks.includes("Work location · Home"));
});

test("Repository tabs distinguish GitHub issues from linked Linear issues", async (t) => {
  const { page: p } = await workspace(t);
  await p.route("**/api/protocol", (r) =>
    r.fulfill({
      json: {
        issues: [
          {
            id: "DEV-1",
            title: "Linked issue",
            links: [repo + "/pull/1"],
            blockedBy: [],
            status: "Open",
          },
        ],
      },
    }),
  );
  await p.reload({ waitUntil: "networkidle" });
  for (const terminal of [false, true]) {
    if (terminal) await p.locator("#view-mode").click();
    if (terminal) await p.locator("#terminal-repos th button").click();
    else await p.keyboard.press("1");
    await p.locator(".repo-tabs").waitFor();
    assert.equal(await p.locator("dialog:modal").count(), terminal ? 0 : 1);
    if (terminal) assert.ok(await p.locator("#terminal-home").isVisible());
    await p.getByRole("button", { name: "GitHub issues 0" }).click();
    await p.getByText("No open GitHub issues.").waitFor();
    await p.getByRole("button", { name: "Linear issues 1" }).click();
    await p.getByText("Linked issue", { exact: true }).waitFor();
    await p.getByRole("button", { name: "Pull requests 4" }).click();
    const row = p.locator(".pull-row").filter({hasText: "Updated PR"});
    await row.getByRole("button", { name: "Review", exact: true }).click();
    await row.getByText("Review & publish").waitFor();
    await row.getByText("Cancel", { exact: true }).click();
    const source = p.locator(".repo-source");
    assert.equal(await source.getAttribute("href"), repo);
    const link = await source.boundingBox();
    const heading = await p.locator("#heading").boundingBox();
    assert.ok(link.x > heading.x + heading.width);
    assert.ok(link.y < heading.y + heading.height && heading.y < link.y + link.height);
    await p.locator(".pull-row").first().waitFor();
    await p.keyboard.press("Escape");
  }
});

test("Activity combines GitHub and Linear and filters before limiting results", async (t) => {
  const merged = Array.from({ length: 22 }, (_, index) => ({
    number: index + 1, url: repo + "/pull/" + (index + 1), mergedAt: "2026-12-15T08:00:00Z",
  }));
  const { page } = await workspace(t, pulls, merged);
  const issue = { id: "DEV-8", title: "Fix rendering", url: "https://linear.app/example/issue/DEV-8",
    updatedAt: "2026-12-16T14:00:00Z", links: [], blockedBy: [], status: "Open" };
  await page.route("**/api/protocol", (route) => route.fulfill({ json: {
    syncedAt: "2026-12-17T00:00:00Z", issues: [issue],
    completed: [{ id: "DEV-7", title: "Ship the fix", url: "https://linear.app/example/issue/DEV-7",
      completedAt: "2026-12-14T08:00:00Z" }],
  } }));
  await page.reload();
  await page.locator("#view-mode").click();
  await page.locator("#home-news").getByText(/DEV-8 updated/).waitFor();
  await page.locator("#terminal-activity").click();
  await page.locator("#home-date").waitFor();
  assert.ok(await page.locator("#home-clocks").isVisible());
  await page.locator("#home-customize").click();
  await page.getByText("Show on Home").waitFor();
  await page.locator("#home-customize").click();
  const rows = page.locator(".activity-row");
  const source = page.getByLabel("Activity source");
  const kind = page.getByLabel("Activity type");
  assert.equal(await rows.count(), 20);
  assert.equal(await rows.first().getAttribute("href"), issue.url);
  await source.selectOption("Linear");
  assert.equal(await rows.count(), 2);
  await kind.selectOption("completed");
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.locator("strong").innerText(), "DEV-7 completed");
  assert.match(await rows.innerText(), /DEV-7 completed Ship the fix/);
  await source.selectOption("GitHub");
  assert.equal(await kind.inputValue(), "");
  assert.equal(await rows.count(), 20);
  await kind.selectOption("release");
  await page.getByText("No matching activity.").waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  await source.selectOption("Linear");
  assert.ok(await page.locator("#home-clocks").isVisible());
  assert.ok(await page.locator("#body").evaluate(el => el.scrollWidth <= el.clientWidth));
});

test("Terminal shows the latest seven days and only active agents", async (t) => {
  const now = new Date();
  const merged = [7, 6, 1, 0, 0].map((age, index) => ({
    number: index + 10,
    url: repo + "/pull/" + (index + 10),
    mergedAt: new Date(now.getFullYear(), now.getMonth(), now.getDate() - age, 12).toISOString(),
  }));
  const { page: p, jobs } = await workspace(t, pulls, merged);
  jobs.push({
    id: "agent",
    running: true,
    kind: "Review",
    title: "Check this change",
    url: pulls[0].url,
    sha: pulls[0].head,
    message: "Reviewing",
  });
  await p.locator("#view-mode").click();
  const bars = p.locator(".repo-updates span");
  assert.equal(await bars.count(), 7);
  const chart = await p.locator(".repo-updates").getAttribute("aria-label");
  const [total, ...days] = chart.split("\n");
  assert.equal(total, "4 PRs merged in the last 7 days");
  assert.deepEqual(days.map((day) => Number(day.split(" · ")[1])), [1, 0, 0, 0, 0, 1, 2]);
  const repositoryLink = p.locator("#terminal-repos").getByRole("link", { name: "team/compiler", exact: true });
  assert.equal(await repositoryLink.getAttribute("href"), repo);
  const running = p.locator("#terminal-running button");
  await running.waitFor();
  await running.click();
  await p.getByText("Review in progress", { exact: true }).waitFor();
  const headerLink = p.locator("#heading").getByRole("link", { name: "compiler #1" });
  assert.equal(await headerLink.getAttribute("href"), pulls[0].url);
  assert.equal(await headerLink.getAttribute("target"), "_blank");
  const ci = p.locator("dialog .title #dialog-ci");
  await ci.getByText("CI passed").waitFor();
  await p.setViewportSize({ width: 320, height: 660 });
  assert.ok(await ci.evaluate((node) => node.parentElement.scrollWidth <= node.parentElement.clientWidth));
  assert.equal(await p.locator(".review-task .review-result p").count(), 0);
  assert.equal(await p.locator(".review-task").getByText(/Commit aaaaaaaa/).count(), 1);
  await p.keyboard.press("Escape");
  jobs.length = 0;
  await running.waitFor({ state: "detached" });
  await p.setViewportSize({ width: 320, height: 660 });
  assert.ok(
    await p
      .locator(".terminal-repositories")
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  );
});

test("Branch and merge actions sit beside Review in the PR row", async (t) => {
  const { page, calls } = await workspace(t, [pulls[4]]);
  let canUpdate = true;
  await page.route("**/api/pr-ci?*", (route) => route.fulfill({ json: {
    ci: "SUCCESS", head: pulls[4].head, base: "main", branch: "feature",
    canUpdate, mergeMethod: canUpdate ? null : "merge",
  } }));
  await page.locator("#view-mode").click();
  await page.locator("#home-reviews").click();
  const row = page.locator(".pull-row");
  const actions = row.locator(".pull-actions");
  for (const name of ["Update branch", "Merge"]) {
    const branch = actions.getByRole("button", {name, exact: true});
    await branch.waitFor();
    for (const width of [1280, 375]) {
      await page.setViewportSize({width, height: 800});
      const review = await actions.getByRole("button", {name: "Review", exact: true}).boundingBox();
      const box = await branch.boundingBox();
      assert.ok(Math.abs(box.y - review.y) < 2);
      assert.ok(box.x > review.x && box.x - review.x - review.width < 10);
    }
    await branch.click();
    canUpdate = false;
    await actions.getByText("Cancel", {exact: true}).click();
  }
  assert.ok(!calls.includes("merge-pr") && !calls.includes("update-branch"));
});

test("Home preferences persist and PR summaries stay in the list", async (t) => {
  const prs = pulls.map((pr) => ({...pr}));
  const { page, calls } = await workspace(t, prs);
  await page.locator("#view-mode").click();
  await page.locator("#home-customize").click();
  await page.locator('#home-panes input[value="activity"]').uncheck();
  await page.reload();
  await page.locator("#home-sync.ready").waitFor();
  assert.equal(await page.locator("#home-activity").isVisible(), false);
  await page.locator("#home-reviews").click();
  const row = page.locator(".pull-row").filter({hasText: "Updated PR"});
  await row.getByText("Summarize").click();
  await row.getByText("Example summary").waitFor();
  assert.equal(await page.locator(".pull-row").count(), 2);
  prs[4].title = "Other PR updated";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByText("Other PR updated").waitFor();
  await row.getByText("Example summary").waitFor();
  assert.equal(calls.filter((name) => name === "summary").length, 1);
  assert.ok(!calls.includes("review"));
});

test("Terminal tools share a stable workspace and Home restores projects", async (t) => {
  const { page } = await workspace(t);
  await page.locator("#view-mode").click();
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 800 });
    const sidebar = page.locator(".terminal-workspace-tools");
    const bounds = await sidebar.boundingBox();
    for (const tool of ["protocol", "activity", "agents", "attention", "home"]) {
      const control = page.locator("#terminal-" + tool);
      await control.click();
      assert.equal(await control.getAttribute("aria-current"), "page");
      assert.deepEqual(await sidebar.boundingBox(), bounds);
      assert.equal(await page.locator(".terminal-repositories").isVisible(), tool === "home");
      assert.equal(await page.locator("dialog:modal").count(), 0);
    }
    await page.locator("#terminal-protocol").click();
    const brand = page.getByRole("button", { name: "Little Provable" });
    await brand.focus();
    await brand.press("Enter");
    assert.equal(await page.locator("#terminal-home").getAttribute("aria-current"), "page");
    assert.equal(await page.locator(".terminal-repositories").isVisible(), true);
  }
});

test("A mapped repository includes unlinked team issues without changing the default team", async (t) => {
  const { page } = await workspace(t);
  const issue = (id) => ({
    id, title: id + " issue", status: "Open", links: [], blockedBy: [],
    url: "https://linear.app/example-workspace/issue/" + id,
  });
  await page.route("**/api/town*", (route) => route.fulfill({json: {
    user: "tester", reviews: [],
    workspace: { name: "Demo", repositories: ["team/compiler"], linear: {
      workspace: "example-workspace", team: "DEV", repositoryTeams: {"team/compiler": "WEB"},
    }},
    repos: [{name: "compiler", fullName: "team/compiler", url: repo, prs: [], issues: [], merged: []}],
  }}));
  await page.route("**/api/protocol*", (route) => route.fulfill({json: {
    defaultTeam: "DEV", issues: [issue("WEB-1"), issue("DEV-1")],
  }}));
  await page.reload({waitUntil: "networkidle"});
  await page.locator("#view-mode").click();
  await page.locator("#terminal-repos th button").click();
  await page.getByText("Linear issues 1").click();
  await page.getByText("WEB-1 issue").waitFor();
  const sync = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/api/protocol?team=WEB"));
  await page.getByRole("button", {name:"Sync WEB"}).click();
  await sync;
  await page.getByText("WEB-1 issue").click();
  assert.equal(await page.getByLabel("Repository for draft PR").inputValue(), "team/compiler");
  await page.locator("#terminal-protocol").click();
  await page.getByText("DEV-1 issue").waitFor();
  assert.equal(await page.getByText("WEB-1 issue").count(), 0);
});

test("Protocol planning shows recorded cycle completion and project dates", async (t) => {
  const { page } = await workspace(t);
  const cycles = [
    { id: "past", number: 16, startsAt: "2026-12-07", endsAt: "2026-12-14", issueCountHistory: [12, 12], completedIssueCountHistory: [0, 9] },
    { id: "current", number: 17, startsAt: "2026-12-14", endsAt: "2026-12-21", isCurrent: true, issueCountHistory: [15, 17], completedIssueCountHistory: [0, 2] },
  ];
  const projects = [{ name: "Sample project", url: "https://linear.app/example-workspace/project/sample-project", startDate: "2026-10-07", targetDate: null }];
  await page.route("**/api/protocol", (route) => route.fulfill({ json: {
    issues: [], syncedAt: "2026-12-16T12:00:00Z",
    planning: { cycles, projects, syncedAt: "2026-12-16T12:00:00Z" },
  } }));
  await page.reload();
  await page.locator("#protocol").click();
  const planning = page.getByRole("button", { name: "Planning", exact: true });
  const modal = page.locator("dialog[open]");
  const bounds = await modal.boundingBox();
  const tabBounds = await planning.boundingBox();
  await planning.click();
  await page.getByText("2 of 17", { exact: true }).waitFor();
  assert.deepEqual(await modal.boundingBox(), bounds);
  assert.deepEqual(await planning.boundingBox(), tabBounds);
  assert.equal(await page.getByRole("link", { name: "Sample project", exact: true }).getAttribute("href"), projects[0].url);
  await page.getByText(/No target date/).waitFor();
  await page.getByRole("button", { name: "Cycle 16", exact: true }).click();
  await page.getByText("9 of 12", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Issues", exact: true }).click();
  assert.deepEqual(await modal.boundingBox(), bounds);
  assert.deepEqual(await planning.boundingBox(), tabBounds);
});

test("GitHub and Linear issue actions start draft PR jobs and show the result", async (t) => {
  const { page: p, jobs } = await workspace(t);
  const issueUrl = repo + "/issues/7";
  const linearUrl = "https://linear.app/example-workspace/issue/DEV-7";
  const issue = {
    title: "GitHub fix",
    url: issueUrl,
    number: 7,
    author: "tester",
    updatedAt: "2026-12-16T10:00:00Z",
  };
  await p.route("**/api/town*", (r) =>
    r.fulfill({
      json: {
        user: "tester",
        reviews: [],
        repos: [
          {
            name: "compiler",
            fullName: "team/compiler",
            url: repo,
            prs: [],
            issues: [issue],
            merged: [],
          },
        ],
      },
    }),
  );
  await p.route("**/api/protocol", (r) =>
    r.fulfill({
      json: {
        issues: [
          {
            id: "DEV-7",
            title: "Linear fix",
            url: linearUrl,
            status: "Open",
            links: [],
            blockedBy: [],
          },
        ],
      },
    }),
  );
  const calls = [];
  const posted = [];
  await p.route("**/api/github-issue*", route => {
    const request = route.request();
    const url = new URL(request.url());
    const comment = { author: "tester", createdAt: issue.updatedAt, url: issueUrl + "#issuecomment-1" };
    if (request.method() === "POST") {
      posted.push(request.postDataJSON());
      if (posted.length === 1) return route.fulfill({ status: 502, json: { error: "Try again." } });
      return route.fulfill({ json: { ...comment, body: posted[1].body, url: issueUrl + "#issuecomment-3" } });
    }
    assert.equal(url.searchParams.get("url"), issueUrl);
    const first = url.searchParams.get("page") === "1";
    return route.fulfill({ json: { ...issue, state: "open", createdAt: issue.updatedAt,
      body: "## Details\nReproduce with `example`\n<img src=x onerror=alert(1)>",
      comments: first ? [{ ...comment, body: "First reply" }] :
        [{ ...comment, body: "Next reply", url: issueUrl + "#issuecomment-2" }], hasMore: first } });
  });
  let issueChat;
  await p.route("**/api/codex", (r) => {
    const body = r.request().postDataJSON();
    if (body.action === "chat-models") return r.fulfill({ json: [{ id: "default", label: "CLI default", efforts: ["default"] }] });
    if (body.action === "chat-history") return r.fulfill({ json: issueChat ? [{
      id: issueChat.id, title: "GitHub fix", pending: false, source: issueChat.source,
    }] : [] });
    if (body.action === "chat-send") {
      assert.deepEqual(body.source, { url: issueUrl, title: issue.title });
      issueChat = { id: body.id, source: body.source, pending: false,
        messages: [{ role: "user", text: body.question }, { role: "assistant", text: "Fixture answer" }] };
      return r.fulfill({ json: issueChat });
    }
    if (body.action === "chat-read") return r.fulfill({ json: issueChat });
    if (body.action === "stop-agent") {
      const task = jobs.find((entry) => entry.id === body.jobId);
      assert.equal(task.url, issueUrl);
      task.running = false;
      task.stopped = true;
      task.message = "Stopped by you.";
      return r.fulfill({ json: { stopped: true } });
    }
    if (body.action !== "draft-pr")
      return r.fulfill({ json: { events: [], messages: [] } });
    calls.push(body);
    const job = {
      id: "draft-" + calls.length,
      kind: "Draft PR",
      running: false,
      link: repo + "/pull/9",
      target: repo,
      title: "Draft fixture",
      url: body.url,
      message: "Draft pull request opened on GitHub.",
      sha: "",
    };
    jobs.push(job);
    return r.fulfill({ json: { job } });
  });
  await p.reload({ waitUntil: "networkidle" });
  await p.locator("#view-mode").click();
  await p.keyboard.press("1");
  await p.getByRole("button", { name: "GitHub issues 1" }).click();
  const modal = p.locator(".github-issue");
  await p.locator(".issue-title").click();
  await modal.getByText("First reply").waitFor();
  assert.equal(await modal.locator("code").innerText(), "example");
  assert.equal(await modal.locator("img").count(), 0);
  await modal.getByText("Load more comments").click();
  await modal.getByText("Next reply").waitFor();
  const reply = modal.getByLabel("New issue comment");
  await reply.fill("My comment");
  await p.keyboard.press("Escape");
  await p.locator(".issue-title").click();
  assert.equal(await reply.inputValue(), "My comment");
  await modal.getByText("Post to GitHub").click();
  await modal.getByText("Try again.").waitFor();
  assert.equal(await reply.inputValue(), "My comment");
  await modal.getByText("Post to GitHub").click();
  await modal.getByText("My comment", { exact: true }).waitFor();
  assert.deepEqual(posted[1], { url: issueUrl, body: "My comment" });
  assert.equal(await reply.inputValue(), "");
  await modal.getByRole("button", { name: "Draft PR", exact: true }).click();
  assert.equal(
    await p.getByRole("link", { name: /Open draft PR/ }).getAttribute("href"),
    repo + "/pull/9",
  );
  assert.equal(calls[0].url, issueUrl);
  await p.keyboard.press("Escape");
  await modal.getByText("Posted to GitHub.").waitFor();
  await p.keyboard.press("Escape");
  await p.locator("#terminal-protocol").click();
  await p.getByText("Linear fix", { exact: true }).click();
  await p.getByLabel("Repository for draft PR").selectOption("team/compiler");
  await p.getByRole("button", { name: "Draft PR", exact: true }).click();
  const draftDetails = p.locator(".draft-task-dialog");
  await draftDetails.getByRole("link", { name: /Open draft PR/ }).waitFor();
  assert.equal(await draftDetails.evaluate((modal) => modal.matches(":modal")), true);
  assert.equal(calls[1].url, linearUrl);
  assert.equal(calls[1].repo, "team/compiler");

  await p.keyboard.press("Escape");
  await draftDetails.waitFor({ state: "detached" });
  await p.getByLabel("Repository for draft PR").waitFor();
  await p.keyboard.press("Escape");
  await p.keyboard.press("1");
  await p.getByRole("button", { name: "GitHub issues 1" }).click();
  const actions = p.locator(".issue-actions");
  const title = p.locator(".issue-row").getByRole("link", { name: issue.title });
  assert.equal(await title.getAttribute("href"), issueUrl);
  const source = await title.boundingBox();
  const chat = await actions.getByRole("button", { name: "Start chat" }).boundingBox();
  assert.ok(chat.x > source.x && Math.abs(chat.y - source.y) < 8);
  await title.click();
  await modal.getByText("First reply").waitFor();
  await modal.getByRole("button", { name: "Start chat" }).click();
  const composer = p.getByRole("textbox", { name: "Ask Codex" });
  await composer.waitFor();
  assert.match(await composer.inputValue(), /GitHub fix/);
  assert.match(await composer.inputValue(), /Reproduce with/);
  assert.equal(issueChat, undefined);
  await p.getByRole("button", { name: "Send to Codex" }).click();
  await p.getByText("Fixture answer").waitFor();
  await p.reload({ waitUntil: "networkidle" });
  await p.keyboard.press("1");
  await p.getByRole("button", { name: "GitHub issues 1" }).click();
  await p.getByRole("button", { name: "Continue chat" }).click();
  await p.getByText("Fixture answer").waitFor();

  await p.keyboard.press("Escape");
  await p.keyboard.press("1");
  await p.getByRole("button", { name: "GitHub issues 1" }).click();
  jobs.unshift({ id: "mock-running-job", kind: "Draft PR", url: issueUrl,
    target: repo, title: issue.title, running: true, message: "Working" });
  const active = p.locator(".issue-agent");
  const inspect = active.getByRole("button", { name: "Draft PR running" });
  await inspect.click();
  await draftDetails.getByRole("status").filter({ hasText: "Working" }).waitFor();
  assert.equal(await draftDetails.evaluate((modal) => modal.matches(":modal")), true);
  await p.keyboard.press("Escape");
  await draftDetails.waitFor({ state: "detached" });
  await inspect.waitFor();
  assert.equal(await p.getByRole("button", { name: "Draft PR", exact: true }).count(), 0);
  await active.getByRole("button", { name: "Stop", exact: true }).click();
  await active.getByRole("button", { name: "Draft PR running" }).waitFor({ state: "hidden" });
  await p.getByRole("button", { name: "Draft PR", exact: true }).waitFor();
});

test("Split diff aligns changes and posts comments against the displayed revision", async (t) => {
  const { page } = await workspace(t);
  await page.route("**/api/diff?*", route => route.fulfill({ json: {
    sha: pulls[0].head, base: "b".repeat(40), total: 1,
    changes: [{ filename: "demo.ts", status: "modified", additions: 2, deletions: 2,
      patch: "@@ -8,3 +9,2 @@\n-old\n-extra\n+new\n same\n@@ -50,0 +51 @@\n+last" }],
  } }));
  const posts = [];
  await page.route("**/api/diff-comment", route => {
    posts.push(route.request().postDataJSON());
    return posts.length === 2
      ? route.fulfill({ status: 409, json: { error: "Reopen this diff." } })
      : route.fulfill({ json: { url: pulls[0].url + "#discussion_r1" } });
  });
  await page.locator("#view-mode").click();
  await page.locator(".workspace-header").getByRole("button", { name: /Review inbox · 2 PRs/ }).click();
  await page.getByText("All repository PRs 4").click();
  await page.getByText("View diff").first().click();
  const diff = page.locator(".diff-viewer");
  const old = await diff.locator(".deletion").first().boundingBox();
  const next = await diff.locator(".addition").first().boundingBox();
  assert.ok(old.x < next.x && old.y === next.y);
  assert.equal(await diff.locator(".diff-blank").count(), 2);
  const submit = diff.getByText("Post to GitHub");
  await diff.getByLabel("Comment on old line 9", { exact: true }).click();
  assert.ok(await submit.isDisabled());
  await diff.locator("textarea").fill("Keep this?");
  await submit.click();
  await diff.getByText("View comment on GitHub").waitFor();
  assert.deepEqual(posts[0], { url: pulls[0].url, sha: pulls[0].head, base: "b".repeat(40),
    path: "demo.ts", side: "LEFT", line: 9, body: "Keep this?" });
  await diff.getByLabel("Comment on new line 51").click();
  await diff.locator("textarea").fill("Explain this change");
  await submit.click();
  await diff.getByText("Reopen this diff.").waitFor();
  assert.equal(posts[1].side, "RIGHT");
  assert.equal(posts[1].line, 51);
  assert.equal(await diff.locator("textarea").inputValue(), "Explain this change");
  await diff.getByText("Cancel").click();
  assert.equal(await diff.locator("textarea").count(), 0);
});

test("Calendar and issue filters keep compact controls and source links", async (t) => {
  const { page } = await workspace(t);
  await page.locator("#view-mode").click();
  await page.locator("#terminal-calendar").click();
  const selected = page.locator(".calendar-toolbar .clock-date");
  const today = await page.locator("#home-date").getAttribute("datetime");
  assert.equal(await selected.getAttribute("datetime"), today);
  const next = page.getByRole("button", { name: "Next day" });
  assert.equal(await next.evaluate(el => getComputedStyle(el).borderTopWidth), "0px");
  await next.click();
  assert.notEqual(await selected.getAttribute("datetime"), today);
  await page.getByRole("button", { name: "Today", exact: true }).click();
  assert.equal(await selected.getAttribute("datetime"), today);
  await page.locator("#terminal-gmail").click();
  const gmail = page.locator("#dialog-subtitle").getByRole("link", { name: "Open Gmail" });
  assert.equal(await gmail.innerText(), "");
  assert.equal(await gmail.getAttribute("href"), "https://mail.google.com/mail/u/0/#inbox");
  await page.locator("#terminal-protocol").click();
  const search = page.getByLabel("Search Linear issues");
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 850 });
    await search.click();
    assert.equal(await search.evaluate(el => getComputedStyle(el).outlineStyle), "none");
    const box = await search.boundingBox();
    const tabs = await page.locator(".signals").boundingBox();
    assert.ok(Math.abs(box.y + box.height / 2 - tabs.y - tabs.height / 2) < 2);
    assert.ok(box.x + box.width <= width);
  }
});
