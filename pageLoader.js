// pageLoader.js — runs in the YouTube PAGE (main world), injected by content.js
// via a <script src=...> tag. Running as the page gives us access to YouTube's
// Polymer internals (ytd-app, yt.config_), which the content script's isolated
// world cannot see. It has NO access to chrome.* APIs, so all communication with
// the content script happens through CustomEvents on `window`:
//   content -> page : "ypt-loader-cmd"  { type: "probe" | "load" | "cancel" }
//   page -> content : "ypt-loader-msg"  { type: "login" | "progress" | "done" | "error", ... }
//
// The fast loader replays YouTube's own internal /youtubei/v1/browse continuation
// API (the same path the page uses while you scroll) to fetch every video's
// metadata at once. It requires the user to be logged in. Any failure emits an
// "error" message so the content script can fall back to scroll-loading.
(() => {
	"use strict";

	const CMD_EVENT = "ypt-loader-cmd";
	const MSG_EVENT = "ypt-loader-msg";

	// Set to true to trace the fast loader in the console (useful if YouTube
	// changes its playlist data format and the loader needs diagnosing).
	const YPT_DEBUG = false;
	const ylog = (...args) => {
		if (YPT_DEBUG) {
			console.log("[YT-PS:page]", ...args);
		}
	};

	let cancelled = false;
	let running = false;

	const post = (payload) => {
		try {
			window.dispatchEvent(
				new CustomEvent(MSG_EVENT, { detail: JSON.stringify(payload) })
			);
		} catch (error) {
			// Ignore — nothing we can do if the bridge is unavailable.
		}
	};

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	// Poll `fn` until it returns a truthy value or the timeout elapses, then
	// return whatever it last produced. Used to tolerate the page not being fully
	// initialized the instant the user clicks (config / app / data may lag,
	// especially right after an SPA navigation).
	const waitFor = async (fn, timeoutMs, step = 150) => {
		const start = Date.now();
		for (;;) {
			let value = null;
			try {
				value = fn();
			} catch (error) {
				value = null;
			}
			if (value) {
				return value;
			}
			if (Date.now() - start >= timeoutMs) {
				return value;
			}
			await sleep(step);
		}
	};

	// Returns true / false when login state is known, or null when it can't be
	// read yet (config not populated). Distinguishing "unknown" from "false" is
	// what prevents a not-yet-ready page from looking like a signed-out user.
	const readLoggedIn = () => {
		try {
			if (window.ytcfg && typeof window.ytcfg.get === "function") {
				const value = window.ytcfg.get("LOGGED_IN");
				if (typeof value === "boolean") {
					return value;
				}
			}
		} catch (error) {
			// fall through
		}
		const config =
			(window.yt && window.yt.config_) ||
			(window.ytcfg && window.ytcfg.data_) ||
			null;
		if (config && typeof config.LOGGED_IN === "boolean") {
			return config.LOGGED_IN;
		}
		return null;
	};

	const isLoggedIn = () => readLoggedIn() === true;

	const getApp = () => document.querySelector("ytd-app");

	const textOf = (node) => {
		if (!node) {
			return "";
		}
		if (typeof node === "string") {
			return node;
		}
		if (node.simpleText) {
			return node.simpleText;
		}
		if (Array.isArray(node.runs)) {
			return node.runs.map((run) => run.text || "").join("");
		}
		return "";
	};

	const unwrapItemSections = (items) =>
		items.flatMap((item) => item.itemSectionRenderer?.contents || [item]);

	const getPlaylistItems = () => {
		const data = getBrowseData();
		const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs;
		const sections = tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents;
		const items = Array.isArray(sections) ? unwrapItemSections(sections) : [];
		const list = items[0]?.playlistVideoListRenderer;
		if (list) {
			return list.contents;
		}

		// Courses put video lockups and the continuation in the section list.
		if (items.some((item) => item.lockupViewModel?.contentType === "LOCKUP_CONTENT_TYPE_VIDEO")) {
			return items;
		}

		return findRendererByKey(data, "playlistVideoListRenderer")?.contents;
	};

	const findRendererByKey = (root, key) => {
		if (!root || typeof root !== "object") {
			return null;
		}
		const queue = [root];
		const visited = new Set();
		let steps = 0;
		while (queue.length && steps < 8000) {
			const current = queue.shift();
			steps += 1;
			if (!current || typeof current !== "object" || visited.has(current)) {
				continue;
			}
			visited.add(current);
			if (current[key] && typeof current[key] === "object") {
				return current[key];
			}
			for (const value of Object.values(current)) {
				if (value && typeof value === "object") {
					queue.push(value);
				}
			}
		}
		return null;
	};

	const getBrowseData = () => {
		const browse = document.querySelector(
			'ytd-browse[page-subtype="playlist"]'
		);
		return (browse && browse.data) || window.ytInitialData || null;
	};

	// Best-effort total from the sidebar stats ("123 videos"). Returns null if the
	// shape isn't found; the content script has its own total detection as backup.
	const getTotal = () => {
		try {
			const data = getBrowseData();
			const items = data?.sidebar?.playlistSidebarRenderer?.items;
			const stats = items?.[0]?.playlistSidebarPrimaryInfoRenderer?.stats;
			if (Array.isArray(stats)) {
				for (const stat of stats) {
					const text = textOf(stat);
					if (/video/i.test(text)) {
						const digits = text.replace(/[^0-9]/g, "");
						if (digits) {
							return Number(digits);
						}
					}
				}
			}
		} catch (error) {
			// ignore
		}
		return null;
	};

	// The continuation token can sit at different depths depending on the page:
	// sometimes directly under continuationCommand, sometimes wrapped inside a
	// commandExecutorCommand (which is why the naive path missed it). Search for it.
	const findTokenDeep = (obj, depth = 0) => {
		if (!obj || typeof obj !== "object" || depth > 10) {
			return null;
		}
		if (obj.continuationCommand && obj.continuationCommand.token) {
			return obj.continuationCommand.token;
		}
		for (const value of Object.values(obj)) {
			if (value && typeof value === "object") {
				const token = findTokenDeep(value, depth + 1);
				if (token) {
					return token;
				}
			}
		}
		return null;
	};

	// Handles both the classic continuationItemRenderer and the newer
	// continuationItemViewModel; the token lives somewhere inside either.
	const getContinuationToken = (items) => {
		const last = items?.[items.length - 1];
		const node =
			last &&
			(last.continuationItemRenderer || last.continuationItemViewModel);
		if (!node) {
			return null;
		}
		return findTokenDeep(node);
	};

	// Read InnerTube credentials from the page config. These are what YouTube
	// itself uses to call its private API; reading them lets us page through the
	// playlist with a plain same-origin fetch instead of relying on a Polymer
	// internal handler (which now routes to a dead legacy endpoint).
	const getInnertube = () => {
		let key = null;
		let context = null;
		try {
			if (window.ytcfg && typeof window.ytcfg.get === "function") {
				key = window.ytcfg.get("INNERTUBE_API_KEY");
				context = window.ytcfg.get("INNERTUBE_CONTEXT");
			}
		} catch (error) {
			// fall through to config_
		}
		const config =
			(window.yt && window.yt.config_) ||
			(window.ytcfg && window.ytcfg.data_) ||
			{};
		key = key || config.INNERTUBE_API_KEY;
		context = context || config.INNERTUBE_CONTEXT;
		return { key, context };
	};

	const extractContinuationItems = (json) => {
		const actions =
			json?.onResponseReceivedActions ||
			json?.onResponseReceivedEndpoints ||
			[];
		for (const action of actions) {
			const items =
				action?.appendContinuationItemsAction?.continuationItems ||
				action?.reloadContinuationItemsCommand?.continuationItems;
			if (Array.isArray(items)) {
				return items;
			}
		}
		const legacy =
			json?.continuationContents?.playlistVideoListContinuation?.contents;
		return Array.isArray(legacy) ? legacy : [];
	};

	// POST directly to the documented continuation endpoint. credentials:include
	// attaches the user's session cookies, so private/members content the user
	// can normally see is included; public/unlisted playlists work regardless.
	const fetchContinuation = async (token) => {
		const { key, context } = getInnertube();
		if (!key || !context) {
			throw new Error("innertube-config-unavailable");
		}
		const url =
			location.origin +
			"/youtubei/v1/browse?key=" +
			encodeURIComponent(key) +
			"&prettyPrint=false";
		const response = await fetch(url, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ context, continuation: token }),
		});
		ylog("continuation http", response.status);
		if (!response.ok) {
			throw new Error("browse-http-" + response.status);
		}
		const json = await response.json();
		const items = extractContinuationItems(json);
		ylog(
			"continuation json keys=", Object.keys(json || {}),
			"items=", items.length,
			"firstItemKeys=", items[0] ? Object.keys(items[0]) : null,
			"lastItemKeys=", items.length ? Object.keys(items[items.length - 1]) : null
		);
		return items;
	};

	// Parse a video from YouTube's newer lockupViewModel shape (used by the
	// continuation responses), pulling out videoId, title and channel.
	const parseLockupVideo = (lockup) => {
		const { contentId: videoId, contentType } = lockup;
		if (!videoId || (contentType && contentType !== "LOCKUP_CONTENT_TYPE_VIDEO")) {
			return null;
		}
		const meta = lockup.metadata && lockup.metadata.lockupMetadataViewModel;
		const title = (meta && meta.title && meta.title.content) || "";
		let channel = "";
		const rows =
			meta &&
			meta.metadata &&
			meta.metadata.contentMetadataViewModel &&
			meta.metadata.contentMetadataViewModel.metadataRows;
		if (Array.isArray(rows)) {
			outer: for (const row of rows) {
				const parts = row && row.metadataParts;
				if (!Array.isArray(parts)) {
					continue;
				}
				for (const part of parts) {
					const text = part && part.text && part.text.content;
					if (text) {
						channel = text;
						break outer;
					}
				}
			}
		}
		return { videoId, title, channel };
	};

	const collectVideos = (items, out) => {
		if (!Array.isArray(items)) {
			return;
		}
		for (const item of items) {
			// Classic renderer shape.
			const video = item.playlistVideoRenderer;
			if (video && video.videoId) {
				out.push({
					videoId: video.videoId,
					title: textOf(video.title),
					channel:
						textOf(video.shortBylineText) || textOf(video.longBylineText),
					index: out.length,
				});
				continue;
			}
			// Newer view-model shape.
			if (item.lockupViewModel) {
				const parsed = parseLockupVideo(item.lockupViewModel);
				if (parsed) {
					out.push({
						videoId: parsed.videoId,
						title: parsed.title,
						channel: parsed.channel,
						index: out.length,
					});
				}
			}
		}
	};

	const READY_TIMEOUT_MS = 5000;

	const loadEntirePlaylist = async () => {
		// The playlist data may not be present the instant the user clicks; give it
		// a moment to appear before deciding it's unavailable.
		let items = await waitFor(getPlaylistItems, READY_TIMEOUT_MS);
		if (!Array.isArray(items)) {
			throw new Error("playlist-data-unavailable");
		}

		const total = getTotal();
		const videos = [];
		const startUrl = location.href;

		collectVideos(items, videos);
		post({ type: "progress", loaded: videos.length, total });

		const initialCount = videos.length;
		let sawContinuation = false;
		let token = getContinuationToken(items);
		ylog("first continuation token?", !!token);

		// Defensive bounds: YouTube serves ~100 videos per continuation page, so the
		// expected page count is total/100. A repeated token or a runaway page count
		// means the response shape changed under us — stop rather than hammer the
		// API with the user's credentials.
		const seenTokens = new Set();
		const maxPages = total ? Math.ceil(total / 50) + 10 : 400;
		let pages = 0;

		while (token && !cancelled && location.href === startUrl) {
			if (seenTokens.has(token)) {
				ylog("continuation token repeated — aborting loop");
				break;
			}
			seenTokens.add(token);
			pages += 1;
			if (pages > maxPages) {
				ylog("continuation page cap hit (", maxPages, ") — aborting loop");
				break;
			}
			sawContinuation = true;
			items = unwrapItemSections(await fetchContinuation(token));
			if (!items.length) {
				break;
			}
			collectVideos(items, videos);
			post({ type: "progress", loaded: videos.length, total });
			token = getContinuationToken(items);
			await sleep(50);
		}

		// A reliable "the parser broke" signal: we followed continuations but they
		// yielded no videos even though we hadn't reached the reported total.
		// A complete course can still have a continuation for related courses.
		const parseLikelyFailed =
			sawContinuation && videos.length === initialCount && (!total || initialCount < total);

		ylog("done: fetched", videos.length, "of total", total, "parseLikelyFailed", parseLikelyFailed);
		post({
			type: "done",
			total: total || null,
			count: videos.length,
			parseLikelyFailed,
			videos: cancelled ? [] : videos,
			cancelled,
		});
	};

	window.addEventListener(CMD_EVENT, (event) => {
		let message;
		try {
			message = JSON.parse(event.detail);
		} catch (error) {
			return;
		}
		if (!message || !message.type) {
			return;
		}

		if (message.type === "probe") {
			post({ type: "login", loggedIn: isLoggedIn() });
			// Total comes from live page data (ytd-browse.data), which the
			// isolated-world content script cannot read itself.
			const total = getTotal();
			if (total) {
				post({ type: "total", total });
			}
			return;
		}

		if (message.type === "cancel") {
			cancelled = true;
			return;
		}

		if (message.type === "load") {
			if (running) {
				return;
			}
			running = true;
			cancelled = false;
			startLoad().finally(() => {
				running = false;
			});
		}
	});

	const startLoad = async () => {
		// Don't mistake a not-yet-initialized page for a signed-out user: if login
		// state isn't readable yet, wait briefly for config to populate before
		// giving up. Only a confirmed signed-out state falls back to scrolling.
		let loggedIn = readLoggedIn();
		ylog("load: initial readLoggedIn=", loggedIn);
		if (loggedIn !== true) {
			loggedIn = await waitFor(
				() => (readLoggedIn() === true ? true : null),
				READY_TIMEOUT_MS
			);
			ylog("load: readLoggedIn after wait=", loggedIn);
		}
		if (loggedIn !== true) {
			ylog("load: giving up as not-logged-in");
			post({ type: "error", message: "not-logged-in", loggedIn: false });
			return;
		}
		try {
			ylog("load: starting playlist fetch");
			await loadEntirePlaylist();
		} catch (error) {
			ylog("load: error", (error && error.message) || error);
			post({
				type: "error",
				message: (error && error.message) || String(error),
			});
		}
	};

	// Announce login state as soon as we're injected so the content script can
	// decide whether the fast path is available before the user clicks anything.
	ylog("injected; initial readLoggedIn=", readLoggedIn());
	post({ type: "login", loggedIn: isLoggedIn() });
})();
