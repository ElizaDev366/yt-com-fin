#!/usr/bin/env node
import {
  deleteWatchChannel,
  deleteWatchTerm,
  closeDb,
  listMatches,
  listRuns,
  listWatchChannels,
  listWatchTerms,
  saveWatchChannel,
  saveWatchTerm,
  searchCommentsAsync,
  stats,
} from "./db.js";
import { scanChannels } from "./scanner.js";
import { asArray, readLineFile, unique } from "./utils.js";

function parseArgs(argv) {
  const flags = {};
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }

    const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
    const key = rawKey.trim();
    const next = argv[index + 1];
    const value =
      inlineValue !== undefined
        ? inlineValue
        : next && !next.startsWith("--")
          ? (index += 1, next)
          : true;

    if (flags[key] === undefined) {
      flags[key] = value;
    } else if (Array.isArray(flags[key])) {
      flags[key].push(value);
    } else {
      flags[key] = [flags[key], value];
    }
  }

  return { flags, positionals };
}

function printHelp() {
  console.log(`
YT Comment Search

Commands:
  sync                         Sync saved channel comments into the local archive
  scan                         Sync comments and record matches for configured or provided terms
  search <query>               Search comments already stored locally
  add-channel <url-or-handle>  Save a channel
  add-term <word-or-phrase>    Save a term
  channels                     List saved channels
  terms                        List saved terms
  runs                         List recent scan runs
  matches                      List recent matches
  stats                        Show local database counts
  serve                        Start the web app

Examples:
  npm run sync -- --max-videos 0 --max-comments 0
  npm run scan -- --channel @Yubico --term csr --max-videos 25 --max-comments 100
  npm run scan -- --channels channels.txt --terms terms.txt
  npm run search -- "certificate signing request"
  npm run search -- --sort likes_desc "certificate signing request"
  node src/cli.js matches --term "heel clicks" --limit 0 --unique
  npm run search -- --regex "upload\\\\s+csr|certificate.*request"
`.trim());
}

function channelArgs(flags) {
  const channels = [
    ...asArray(flags.channel),
    ...asArray(flags.channels).flatMap((file) => readLineFile(file)),
  ];
  return unique(channels);
}

function termArgs(flags) {
  const terms = [
    ...asArray(flags.term),
    ...asArray(flags.terms).flatMap((file) => readLineFile(file)),
  ];
  return unique(terms);
}

function printResults(results) {
  if (!results.length) {
    console.log("No results.");
    return;
  }
  for (const result of results) {
    console.log(`${result.video_title || result.video_id}`);
    console.log(`  ${result.channel_title || result.channel_id} · ${result.match_scope === "title" ? "title match" : result.author || "Unknown author"}`);
    if (result.term) console.log(`  term: ${result.term}`);
    console.log(`  ${result.result_url}`);
    console.log(`  ${result.match_scope === "title" ? `Title: ${result.excerpt}` : result.excerpt}`);
    console.log("");
  }
}

async function main() {
  const [command = "help", ...rest] = process.argv.slice(2);
  const { flags, positionals } = parseArgs(rest);

  if (command === "help" || flags.help) {
    printHelp();
    return;
  }

  if (command === "add-channel") {
    const input = positionals[0];
    if (!input) throw new Error("Usage: add-channel <url-or-handle>");
    const row = saveWatchChannel(input, flags.label || "");
    console.log(`Saved channel: ${row.label || row.input}`);
    return;
  }

  if (command === "add-term") {
    const term = positionals.join(" ").trim();
    if (!term) throw new Error("Usage: add-term <word-or-phrase>");
    saveWatchTerm(term);
    console.log(`Saved term: ${term}`);
    return;
  }

  if (command === "channels") {
    for (const channel of listWatchChannels()) console.log(`${channel.input}${channel.label ? `\t${channel.label}` : ""}`);
    return;
  }

  if (command === "terms") {
    for (const term of listWatchTerms()) console.log(term.term);
    return;
  }

  if (command === "remove-channel") {
    const input = positionals[0];
    if (!input) throw new Error("Usage: remove-channel <url-or-handle>");
    deleteWatchChannel(input);
    console.log(`Removed channel: ${input}`);
    return;
  }

  if (command === "remove-term") {
    const term = positionals.join(" ").trim();
    if (!term) throw new Error("Usage: remove-term <word-or-phrase>");
    deleteWatchTerm(term);
    console.log(`Removed term: ${term}`);
    return;
  }

  if (command === "scan" || command === "sync") {
    let lastMessage = "";
    const syncAll = command === "sync";
    const result = await scanChannels({
      channelInputs: channelArgs(flags),
      terms: termArgs(flags),
      maxVideosPerChannel: Number(flags["max-videos"] ?? (syncAll ? 0 : 25)),
      maxCommentsPerVideo: Number(flags["max-comments"] ?? (syncAll ? 0 : 100)),
      regexMode: Boolean(flags.regex),
      onProgress(event) {
        if (event.message && event.message !== lastMessage) {
          console.error(event.message);
          lastMessage = event.message;
        }
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "search") {
    const query = positionals.join(" ").trim();
    if (!query) throw new Error("Usage: search <query>");
    const results = await searchCommentsAsync(query, {
      regexMode: Boolean(flags.regex),
      limit: Number(flags.limit || 50),
      sort: flags.sort || "relevance",
    });
    printResults(results);
    return;
  }

  if (command === "runs") {
    for (const run of listRuns(Number(flags.limit || 20))) {
      console.log(`${run.started_at}\t${run.status}\t${run.matches_found} matches\t${run.id}`);
    }
    return;
  }

  if (command === "matches") {
    printResults(listMatches({
      runId: flags.run || "",
      term: flags.term || "",
      limit: Number(flags.limit || 50),
      uniqueComments: Boolean(flags.unique),
    }));
    return;
  }

  if (command === "stats") {
    console.log(JSON.stringify(stats(), null, 2));
    return;
  }

  if (command === "serve") {
    const { startServer } = await import("./server.js");
    startServer(Number(flags.port || process.env.PORT || 3333));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main()
  .finally(() => {
    if (process.argv[2] !== "serve") closeDb();
  })
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
