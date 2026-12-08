// run.js — orchestrate fetch → editorial → render → publish, one post per run.
//
// SAFETY: dry-run is the DEFAULT. Nothing is posted unless you pass --live.
//   node src/run.js            # dry-run: fetch+editorial+render, print caption
//   node src/run.js --dry-run  # same, explicit
//   node src/run.js --live     # actually publish to Instagram
import { fetchArticles, markPosted, DEFAULT_LEDGER } from "./fetch.js";
import { pickArticle, pickOrangeWords, writeCaption, writeFacebookCaption } from "./editorial.js";
import { scoreArticle } from "./scoring.js";
import { vetHero } from "./hero.js";
import { render, SPOTLIGHT_TEMPLATE } from "./render.js";
import { publishCard, publishStory, publishToFacebook } from "./publish.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(__dirname, "../out/card.jpg");

// Posting slots are hours apart; GitHub's own cron can fire the SAME slot late
// (observed up to ~30+ min) even after a manual/watchdog dispatch already
// covered it. This cooldown makes overlapping triggers a safe no-op instead
// of a duplicate post, regardless of which trigger source is "late."
const COOLDOWN_MINUTES = Number(process.env.HAROLD_COOLDOWN_MINUTES) || 60;

function parseArgs(argv) {
  const live = argv.includes("--live");
  // dry-run is the default; --live is the only way to disable it.
  return { dryRun: !live };
}

const SLOTS = new Set(["morning", "midday", "afternoon", "evening"]);

/** Which of the 4 daily posting windows this run falls in, America/Chicago wall clock. */
function currentSlot(now = new Date()) {
  const override = (process.env.HAROLD_SLOT || "").trim().toLowerCase();
  if (SLOTS.has(override)) return override;
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }).format(now)
  );
  if (hour < 11) return "morning";
  if (hour < 14) return "midday";
  if (hour < 17) return "afternoon";
  return "evening";
}

/** Minutes since the ledger's most recent post, or Infinity if there is none. */
async function minutesSinceLastPost(ledgerPath) {
  let ledger;
  try {
    ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  } catch {
    return Infinity;
  }
  const last = ledger.posted?.[0];
  if (!last?.postedAt) return Infinity;
  return (Date.now() - new Date(last.postedAt).getTime()) / 60_000;
}

const POSTS_PER_DAY = 4;

const chicagoDate = (d) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(d);

/** How many ledger posts landed on yesterday's America/Chicago calendar date. */
async function postsYesterday(ledgerPath, now = new Date()) {
  let ledger;
  try {
    ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  } catch {
    return 0;
  }
  const yesterday = chicagoDate(new Date(now.getTime() - 24 * 60 * 60_000));
  return (ledger.posted || []).filter((p) => p.postedAt && chicagoDate(new Date(p.postedAt)) === yesterday).length;
}

/** How many ledger posts landed on today's America/Chicago calendar date. */
async function postsToday(ledgerPath, now = new Date()) {
  let ledger;
  try {
    ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  } catch {
    return 0;
  }
  const today = chicagoDate(now);
  return (ledger.posted || []).filter((p) => p.postedAt && chicagoDate(new Date(p.postedAt)) === today).length;
}

export async function main(argv = process.argv.slice(2)) {
  const { dryRun } = parseArgs(argv);
  console.log(`[run] mode: ${dryRun ? "DRY-RUN (no posting)" : "LIVE"}`);

  // Make-up rule (Joe, 25 Nov 2026): if yesterday ended with fewer than the
  // 4 scheduled posts, the 10:37am make-up slot adds one extra post between
  // the 9am and 12pm posts. Otherwise the make-up slot does nothing.
  if ((process.env.HAROLD_MAKEUP || "").trim().toLowerCase() === "true") {
    const count = await postsYesterday(DEFAULT_LEDGER);
    if (count >= POSTS_PER_DAY) {
      console.log(`[run] make-up slot: yesterday had ${count} posts (>= ${POSTS_PER_DAY}) — nothing to make up.`);
      return { status: "makeup-not-needed", count };
    }
    console.log(`[run] make-up slot: yesterday had only ${count}/${POSTS_PER_DAY} posts — posting a make-up.`);
  }

  // Daily cap (live only), added 2 Dec 2026 when Joe removed the workflow's
  // lateness cap so every scheduled run posts however late GitHub starts it.
  // Late scheduled runs plus the repository_dispatch backup clock could
  // otherwise put out ~8 posts a day; this keeps it at 4 per America/Chicago
  // day, or 5 on the day after a short day. (Until 8 Dec 2026 only the
  // make-up run itself got the 5th place, so a later run found the day full
  // and a regular slot went missing, as on 3 Dec.)
  if (!dryRun) {
    const shortYesterday = (await postsYesterday(DEFAULT_LEDGER)) < POSTS_PER_DAY;
    const cap = POSTS_PER_DAY + (shortYesterday ? 1 : 0);
    const today = await postsToday(DEFAULT_LEDGER);
    if (today >= cap) {
      console.log(`[run] daily cap: ${today} posts already today (cap ${cap}) — skipping.`);
      return { status: "daily-cap-skip", today };
    }
  }

  // Cooldown guard (live only): if something posted very recently, this is
  // almost certainly an overlapping trigger for the slot already covered
  // (e.g. GitHub's own cron firing late after a manual catch-up already ran).
  // Skip rather than post a second article for the same slot.
  if (!dryRun) {
    const sinceLast = await minutesSinceLastPost(DEFAULT_LEDGER);
    if (sinceLast < COOLDOWN_MINUTES) {
      console.log(
        `[run] last post was ${sinceLast.toFixed(1)}m ago (< ${COOLDOWN_MINUTES}m cooldown) — ` +
          `this slot looks already covered by another trigger. Skipping to avoid a duplicate post.`
      );
      return { status: "cooldown-skip", sinceLast };
    }
  }

  // 1) fetch
  const slot = currentSlot();
  console.log(`[run] slot: ${slot}`);
  const items = await fetchArticles({ limit: 5 });
  const article = pickArticle(items, { slot });
  if (!article) {
    console.log("[run] no unposted articles — nothing to do.");
    return { status: "empty" };
  }
  console.log(`[run] article: ${article.title}`);
  console.log(`[run] link:    ${article.link}`);
  if (!article.heroImage) {
    throw new Error("[run] selected article has no hero image; aborting.");
  }

  // 2) editorial — Animal Spotlight template for animal/pet-topic picks
  // (layout approved by Joe 12 Sep 2026). REVERSED 17 Nov 2026: the
  // template originally burned a short 2-4 word punchy phrase onto the
  // image instead of the real headline (writeSpotlightHeadline()) -- Joe's
  // own 2-year Meta dashboard, sorted by Follows, shows every real
  // follow-getter uses the full, specific headline as the overlay (e.g.
  // "Antiviral Chewing Gum Cuts Risk of Certain Head and Neck Cancers to
  // Almost Zero in New Study" -- 766 follows). A same-day comparison nails
  // it down further: the 10/22 Animal Spotlight post ("Island Comes
  // Alive") got ~12 likes and 0 follows while a same-day standard-card
  // post got 3,532 likes and 146 follows -- the short-phrase convention,
  // not the visual template (badge/tag/layout), looks like the problem.
  // Spotlight now gets the identical full-headline treatment as the
  // standard card; only the visual template differs. writeSpotlightHeadline()
  // stays in editorial.js, unused, in case this needs revisiting.
  const isAnimalSpotlight = scoreArticle(article).topicLabel === "animals & pets";
  const headline = (article.title || "").toUpperCase();
  const orangeWords = await pickOrangeWords(headline);
  const template = isAnimalSpotlight ? SPOTLIGHT_TEMPLATE : undefined;
  if (isAnimalSpotlight) console.log(`[run] Animal Spotlight template selected (full headline)`);
  // Always the real article title + blurb, regardless of template -- one
  // call either way (editorialize() is NOT used here specifically to avoid
  // calling writeCaption twice).
  const caption = await writeCaption(article);

  // 2b) photo-editor gate: judge the hero, maybe substitute stock
  const hero = await vetHero({ heroImage: article.heroImage, title: article.title });

  // 3) render
  const rendered = await render({
    heroImage: hero.url,
    headline,
    orangeWords,
    out: OUT,
    template,
  });
  console.log(`[run] rendered ${rendered.path} (${rendered.width}×${rendered.height})`);

  console.log("\n--------- CAPTION ---------\n" + caption + "\n---------------------------\n");

  if (dryRun) {
    console.log(`[run] DRY-RUN complete. Eyeball ${rendered.path}. Nothing posted.`);
    return { status: "dry-run", article, headline, orangeWords, caption, out: rendered.path };
  }

  // 4) publish (live only)
  const { mediaId, imageUrl } = await publishCard({ imagePath: OUT, caption });
  await markPosted({ ...article, postedAt: new Date().toISOString() }, DEFAULT_LEDGER);
  console.log(`[run] LIVE post complete. media=${mediaId} url=${imageUrl}`);

  // 5) cross-post to Stories -- DISABLED 2026-09-17 (Joe caught it live):
  // Instagram does NOT letterbox a 4:5 image into the 9:16 Stories canvas
  // the way assumed when this shipped -- it COVER-scales (fills the frame,
  // crops overflow) rather than CONTAIN-scales (bars, nothing lost). Net
  // effect: the headline gets cropped off both left and right edges,
  // unreadable. Confirmed on a real posted Story, not a guess. Every post
  // since Stories cross-posting shipped has been doing this. Off until a
  // real 9:16-native render exists (see harold/template/spotlight-card.*
  // for the pattern -- a distinct template, not a scaled reuse of the feed
  // card) -- that's real follow-up work, not a quick fix to rush blind.
  let storyMediaId = null;
  /*
  try {
    const story = await publishStory({ imageUrl });
    storyMediaId = story.mediaId;
  } catch (err) {
    console.warn(`[run] story cross-post failed (feed post already succeeded): ${err.message}`);
  }
  */

  // 6) cross-post to Facebook -- off by default (HAROLD_FACEBOOK_ENABLED repo
  // variable). Requested by Stephanie Sharis 28 Oct 2026 after Facebook went
  // dark when Andy's posting handoff never happened. Non-blocking: a feed
  // post that already succeeded on Instagram must never be undone by a
  // Facebook failure, same discipline as the Stories cross-post above.
  let facebookPostId = null;
  if ((process.env.HAROLD_FACEBOOK_ENABLED || "").trim().toLowerCase() === "true") {
    try {
      const fbCaption = await writeFacebookCaption(article);
      const fb = await publishToFacebook({ imageUrl, caption: fbCaption });
      facebookPostId = fb.postId;
      console.log(`[run] Facebook cross-post complete. post=${fb.postId}`);
    } catch (err) {
      console.warn(`[run] Facebook cross-post failed (Instagram post already succeeded): ${err.message}`);
    }
  }

  return { status: "posted", mediaId, storyMediaId, facebookPostId, article };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
