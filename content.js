(() => {
	const SEARCH_BAR_ID = "ypt-search-bar";
	const SEARCH_INPUT_ID = "ypt-search-input";
	const SEARCH_COUNT_ID = "ypt-search-count";
	const SEARCH_ACTIONS_ID = "ypt-search-actions";
	const SEARCH_PREV_ID = "ypt-search-prev";
	const SEARCH_NEXT_ID = "ypt-search-next";
	const SEARCH_STATUS_ID = "ypt-search-status";
	const SEARCH_LOAD_ID = "ypt-search-load";
	const SEARCH_STOP_ID = "ypt-search-stop";
	const HIGHLIGHT_CLASS = "ypt-highlight";
	const ACTIVE_CLASS = "ypt-active";
	const CONTEXT = {
		BROWSE: "browse",
		WATCH: "watch",
	};

	let playlistObserver = null;
	let bootObserver = null;
	let bootCheckScheduled = false;
	let currentContext = null;
	let currentRenderer = null;
	let currentParts = null;
	let ui = null;
	let setupQueued = false;
	let matchRefreshTimer = null;
	let inputDebounceTimer = null;
	const searchState = {
		query: "",
		matches: [],
		index: -1,
	};
	const loadState = {
		loaded: 0,
		total: null,
		totalApprox: false,
		totalChecked: false,
		isLoading: false,
		stopRequested: false,
		noGrowthStreak: 0,
		// Fast (API) loader state
		fastLoaded: false,
		fastInProgress: false,
		isLoggedIn: false,
		loginKnown: false,
	};

	// In-memory index of the whole playlist. Filled instantly by the fast API
	// loader (metadata only, no DOM rows) or derived from the DOM in scroll mode.
	// Each entry: { videoId, title, channel, index, node|null }
	let playlistIndex = [];
	let videoNodeMap = new Map();
	// Set true whenever rendered rows may have changed (mutation observed / state
	// reset); consumed by ensureNodeMap() so the map is rebuilt at most once per
	// batch of DOM changes instead of once per search call.
	let videoNodeMapDirty = true;
	// Incremented on every state reset (context/renderer change). Long-running
	// async tasks capture the value at start and abort when it changes, so a
	// task from a previous page can never touch the new page's state.
	let loadGeneration = 0;

	const settingsState = {
		highlightColor: YPT_DEFAULT_SETTINGS.highlightColor,
		customColor: YPT_DEFAULT_SETTINGS.customColor,
		scrollBehavior: YPT_DEFAULT_SETTINGS.scrollBehavior,
		autoLoadAll: YPT_DEFAULT_SETTINGS.autoLoadAll,
		searchMode: YPT_DEFAULT_SETTINGS.searchMode,
		loadingMethod: YPT_DEFAULT_SETTINGS.loadingMethod,
	};

	const getScrollBehaviorOption = () =>
		settingsState.scrollBehavior === "instant" ? "auto" : "smooth";

	const applyHighlightColor = (colorName) => {
		const hex =
			colorName === "custom"
				? settingsState.customColor || YPT_DEFAULT_SETTINGS.customColor
				: YPT_COLORS[colorName] || YPT_COLORS.red;
		document.documentElement.style.setProperty("--ypt-highlight-color", hex);
		document.documentElement.style.setProperty("--ypt-highlight-rgb", yptHexToRgbStr(hex));
	};

	const getPlaceholderText = (mode) => {
		const isWatch = currentContext === CONTEXT.WATCH;
		if (mode === "titles") {
			return isWatch ? "Search by title..." : "Search by title (use @ to search channel)...";
		}
		if (mode === "channels") {
			return "Search by channel name...";
		}
		if (mode === "both") {
			return isWatch ? "Search playlist..." : "Search title or channel...";
		}
		return "Search in playlist";
	};

	const updatePlaceholder = () => {
		if (!ui || !ui.input) {
			return;
		}
		ui.input.placeholder = getPlaceholderText(settingsState.searchMode);
	};

	const initSettings = () => {
		const storage = typeof chrome !== "undefined" && chrome.storage ? chrome.storage : (typeof browser !== "undefined" && browser.storage ? browser.storage : null);
		if (!storage || !storage.sync) {
			return;
		}

		storage.sync.get({ ...settingsState }, (items) => {
			Object.assign(settingsState, items);
			applyHighlightColor(settingsState.highlightColor);
			updatePlaceholder();
		});

		storage.onChanged.addListener((changes, areaName) => {
			if (areaName === "sync") {
				let changed = false;
				let modeChanged = false;
				for (const [key, value] of Object.entries(changes)) {
					if (key in settingsState) {
						settingsState[key] = value.newValue;
						changed = true;
						if (key === "searchMode") {
							modeChanged = true;
						}
					}
				}
				if (changed) {
					applyHighlightColor(settingsState.highlightColor);
					if (modeChanged) {
						updatePlaceholder();
						if (ui && ui.input) {
							updateMatches(ui.input.value, { resetIndex: false });
						}
					}
				}
			}
		});
	};

	initSettings();

	const isPlaylistUrl = () => {
		try {
			const url = new URL(window.location.href);
			if (url.pathname === "/playlist") {
				return true;
			}
			return url.pathname === "/watch" && url.searchParams.has("list");
		} catch (error) {
			return false;
		}
	};

	const resetLoadState = () => {
		loadGeneration += 1;
		if (fastFinish) {
			// A fast load from the previous page is still pending. Settle it as
			// "aborted" (not false!) so the awaiting loadAll() does NOT fall back
			// to scroll-loading on the new page, and stop the page-world fetch.
			const finish = fastFinish;
			sendLoaderCmd("cancel");
			finish("aborted");
		}
		loadState.loaded = 0;
		loadState.total = null;
		loadState.totalApprox = false;
		loadState.totalChecked = false;
		loadState.isLoading = false;
		loadState.stopRequested = false;
		loadState.noGrowthStreak = 0;
		loadState.fastLoaded = false;
		loadState.fastInProgress = false;
		// Login state persists for the page lifetime (SPA navigation does not
		// change it), so loginKnown / isLoggedIn are intentionally not reset.
		playlistIndex = [];
		videoNodeMap = new Map();
		videoNodeMapDirty = true;
	};

	const isRendererVisible = (renderer) => {
		if (!renderer) {
			return false;
		}

		if (renderer.hasAttribute("hidden")) {
			return false;
		}

		if (renderer.getAttribute("aria-hidden") === "true") {
			return false;
		}

		const style = window.getComputedStyle(renderer);
		if (style.display === "none" || style.visibility === "hidden") {
			return false;
		}

		return true;
	};

	const getActiveWatchRenderer = () => {
		const renderers = Array.from(
			document.querySelectorAll("ytd-playlist-panel-renderer")
		);
		return renderers.find(isRendererVisible) || null;
	};

	const findWatchActionsRow = (renderer) => {
		const loopButton = renderer.querySelector(
			"ytd-playlist-loop-button-renderer"
		);
		if (loopButton && loopButton.parentElement) {
			return loopButton.parentElement;
		}

		const shuffleButton = renderer.querySelector(
			"ytd-playlist-shuffle-button-renderer"
		);
		if (shuffleButton && shuffleButton.parentElement) {
			return shuffleButton.parentElement;
		}

		return (
			renderer.querySelector("#top-level-buttons") ||
			renderer.querySelector("#playlist-action-menu") ||
			renderer.querySelector("#playlist-actions") ||
			renderer.querySelector("#header")
		);
	};

	const getBrowsePlaylistParts = () => {
		const renderer = Array.from(
			document.querySelectorAll("ytd-playlist-video-list-renderer")
		).find((el) => !el.closest("[hidden]")) || null;
		if (!renderer) {
			return null;
		}

		const contents = renderer.querySelector("#contents");
		if (!contents) {
			return null;
		}

		return {
			renderer,
			contents,
			actionsRow: null,
			scrollContainer: null,
			context: CONTEXT.BROWSE,
		};
	};

	const getWatchPlaylistParts = () => {
		const renderer = getActiveWatchRenderer();
		if (!renderer) {
			return null;
		}

		const contents =
			renderer.querySelector("#contents") ||
			renderer.querySelector("#items") ||
			renderer;

		return {
			renderer,
			contents,
			actionsRow: findWatchActionsRow(renderer),
			scrollContainer: contents,
			context: CONTEXT.WATCH,
		};
	};

	// Context must follow the URL, not DOM presence: YouTube's page manager keeps
	// previous pages' DOM in the document (hidden), so a stale browse renderer can
	// still match selectors while the user is on a watch page.
	const getPlaylistParts = () => {
		if (window.location.pathname === "/watch") {
			return getWatchPlaylistParts();
		}
		return getBrowsePlaylistParts() || getWatchPlaylistParts();
	};

	const hasChipFilters = () => {
		const selectors = [
			"ytd-feed-filter-chip-bar-renderer",
			"yt-chip-cloud-renderer",
			"#chips",
			"#chip-bar",
			".ytChipBarViewModelChipBarScrollContainer",
		];
		for (const selector of selectors) {
			const el = document.querySelector(selector);
			if (el && el.offsetHeight > 0) {
				return true;
			}
		}
		return false;
	};

	// Return the child with the given id, creating (and initializing) it once if missing
	const ensureChild = (parent, tag, id, init, options = {}) => {
		let el = parent.querySelector(`#${id}`);
		if (!el) {
			el = document.createElement(tag);
			el.id = id;
			if (init) {
				init(el);
			}
			if (options.first && parent.firstChild) {
				parent.insertBefore(el, parent.firstChild);
			} else {
				parent.appendChild(el);
			}
		}
		return el;
	};

	const buildSearchBarChildren = (bar) => {
		const input = ensureChild(
			bar,
			"input",
			SEARCH_INPUT_ID,
			(el) => {
				el.type = "text";
				el.placeholder = getPlaceholderText(settingsState.searchMode);
				el.autocomplete = "off";
				el.spellcheck = false;
			},
			{ first: true }
		);

		const actionsContainer = ensureChild(bar, "div", SEARCH_ACTIONS_ID);

		const status = ensureChild(actionsContainer, "span", SEARCH_STATUS_ID);

		const count = ensureChild(actionsContainer, "span", SEARCH_COUNT_ID, (el) => {
			el.setAttribute("aria-live", "polite");
		});

		const prevButton = ensureChild(actionsContainer, "button", SEARCH_PREV_ID, (el) => {
			el.type = "button";
			el.textContent = "<";
			el.setAttribute("aria-label", "Previous match");
		});

		const nextButton = ensureChild(actionsContainer, "button", SEARCH_NEXT_ID, (el) => {
			el.type = "button";
			el.textContent = ">";
			el.setAttribute("aria-label", "Next match");
		});

		const loadButton = ensureChild(actionsContainer, "button", SEARCH_LOAD_ID, (el) => {
			el.type = "button";
			el.textContent = "Load all";
			el.setAttribute("aria-label", "Load all playlist videos");
		});

		const stopButton = ensureChild(actionsContainer, "button", SEARCH_STOP_ID, (el) => {
			el.type = "button";
			el.textContent = "Stop";
			el.hidden = true;
			el.setAttribute("aria-label", "Stop loading");
		});

		return {
			input,
			status,
			count,
			prevButton,
			nextButton,
			loadButton,
			stopButton,
		};
	};

	const ensureSearchBar = (renderer, contents, options = {}) => {
		const { context, actionsRow } = options;
		const useInline = context === CONTEXT.WATCH;

		let bar = document.getElementById(SEARCH_BAR_ID);
		if (!bar) {
			bar = document.createElement("div");
			bar.id = SEARCH_BAR_ID;
		}
		bar.classList.toggle("ypt-inline", useInline);

		if (useInline && actionsRow) {
			if (bar.parentElement !== actionsRow) {
				actionsRow.appendChild(bar);
			}
		} else if (renderer && contents) {
			if (bar.parentElement !== renderer) {
				renderer.insertBefore(bar, contents);
			}
		} else if (renderer && !bar.parentElement) {
			renderer.appendChild(bar);
		}

		return buildSearchBarChildren(bar);
	};

	const getVideoItems = () => {
		if (currentContext === CONTEXT.WATCH) {
			const root =
				currentRenderer && currentRenderer.isConnected
					? currentRenderer
					: document;
			return Array.from(
				root.querySelectorAll("ytd-playlist-panel-video-renderer")
			);
		}

		if (currentContext === CONTEXT.BROWSE) {
			return Array.from(
				document.querySelectorAll("ytd-playlist-video-renderer")
			);
		}

		return Array.from(
			document.querySelectorAll(
				"ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer"
			)
		);
	};

	const getContinuationItem = () => {
		if (currentContext === CONTEXT.WATCH) {
			const root =
				currentRenderer && currentRenderer.isConnected
					? currentRenderer
					: document;
			return root.querySelector("ytd-continuation-item-renderer");
		}

		return document.querySelector(
			"ytd-playlist-video-list-renderer ytd-continuation-item-renderer"
		);
	};

	const getTitleText = (item) => {
		const title = item.querySelector("#video-title");
		return title ? title.textContent.trim() : "";
	};

	const getChannelText = (item) => {
		const selectors = [
			"ytd-channel-name a",
			"#channel-name a",
			"#byline a",
			"ytd-channel-name",
			"#channel-name",
			"#byline-container",
			"#byline",
			".ytd-channel-name",
			"#metadata"
		];
		for (const selector of selectors) {
			const el = item.querySelector(selector);
			if (el) {
				const text = el.textContent.trim();
				if (text) {
					return text.replace(/\s+/g, ' ');
				}
			}
		}
		return "";
	};

	const getVideoIdFromItem = (item) => {
		const anchor =
			item.querySelector("a#thumbnail") ||
			item.querySelector("a#video-title") ||
			item.querySelector('a[href*="watch"]');
		const href = anchor && anchor.getAttribute("href");
		if (!href) {
			return null;
		}
		// Cheap parse — this runs once per rendered row on every node-map refresh,
		// so avoid the cost of constructing a URL object per row.
		const match = href.match(/[?&]v=([^&#]+)/);
		return match ? match[1] : null;
	};

	// Rebuild the videoId -> rendered DOM node map from whatever is currently in
	// the DOM. Used to attach fast-loaded index entries to their rows as they
	// render, and to look up a row when navigating to a match.
	const refreshNodeMap = () => {
		videoNodeMap = new Map();
		for (const item of getVideoItems()) {
			const id = getVideoIdFromItem(item);
			if (id) {
				videoNodeMap.set(id, item);
			}
		}
		videoNodeMapDirty = false;
	};

	const ensureNodeMap = () => {
		if (videoNodeMapDirty) {
			refreshNodeMap();
		}
	};

	// Source of truth for search. In fast mode this is the full fetched index with
	// node references refreshed from the DOM; otherwise it is derived from the
	// currently rendered rows (today's behavior).
	const getEntries = () => {
		if (loadState.fastLoaded && playlistIndex.length) {
			ensureNodeMap();
			for (const entry of playlistIndex) {
				entry.node = videoNodeMap.get(entry.videoId) || null;
			}
			return playlistIndex;
		}
		return getVideoItems().map((item, i) => ({
			videoId: getVideoIdFromItem(item),
			title: getTitleText(item),
			channel: getChannelText(item),
			index: i,
			node: item,
		}));
	};

	const clearHighlights = () => {
		for (const item of getVideoItems()) {
			item.classList.remove(HIGHLIGHT_CLASS, ACTIVE_CLASS);
		}
	};

	const parseNumberValue = (value) => {
		if (value === null || value === undefined) {
			return null;
		}

		const cleaned = String(value).replace(/[^0-9]/g, "");
		if (!cleaned) {
			return null;
		}

		const parsed = Number(cleaned);
		return Number.isFinite(parsed) ? parsed : null;
	};

	const extractRunsText = (textData) => {
		if (!textData) {
			return "";
		}

		if (typeof textData === "string") {
			return textData;
		}

		if (textData.simpleText) {
			return textData.simpleText;
		}

		if (Array.isArray(textData.runs)) {
			return textData.runs.map((run) => run.text || "").join("");
		}

		return "";
	};

	const parseTotalFromText = (text) => {
		if (!text) {
			return { total: null, approx: false };
		}

		const normalized = text.toLowerCase();
		const isApprox = normalized.includes("~") || normalized.includes("about");
		const match = normalized.match(/([0-9][0-9,\.\s]*)\s+videos?/);
		const parsed = match ? parseNumberValue(match[1]) : parseNumberValue(text);
		return { total: parsed, approx: isApprox };
	};

	const findTotalInInitialData = (data) => {
		if (!data || typeof data !== "object") {
			return { total: null, approx: false };
		}

		const queue = [data];
		const visited = new Set();
		let steps = 0;
		const maxSteps = 5000;

		while (queue.length && steps < maxSteps) {
			const current = queue.shift();
			steps += 1;

			if (!current || typeof current !== "object") {
				continue;
			}

			if (visited.has(current)) {
				continue;
			}
			visited.add(current);

			if (typeof current.totalVideos === "number") {
				return { total: current.totalVideos, approx: false };
			}

			if (typeof current.totalVideos === "string") {
				return { total: parseNumberValue(current.totalVideos), approx: false };
			}

			if (current.totalVideosText) {
				const parsed = parseTotalFromText(
					extractRunsText(current.totalVideosText)
				);
				if (parsed.total) {
					return parsed;
				}
			}

			if (Array.isArray(current.stats)) {
				const statsText = current.stats
					.map((stat) => extractRunsText(stat))
					.join(" ");
				const parsed = parseTotalFromText(statsText);
				if (parsed.total) {
					return parsed;
				}
			}

			for (const value of Object.values(current)) {
				if (value && typeof value === "object") {
					queue.push(value);
				}
			}
		}

		return { total: null, approx: false };
	};

	const getInitialDataFromPage = () => {
		try {
			if (window.ytInitialData && typeof window.ytInitialData === "object") {
				return window.ytInitialData;
			}
		} catch (error) {
			return null;
		}

		for (const script of Array.from(document.scripts)) {
			const text = script.textContent;
			if (!text || !text.includes("ytInitialData")) {
				continue;
			}

			if (text.length > 5000000) {
				continue;
			}

			const marker = "ytInitialData =";
			const markerIndex = text.indexOf(marker);
			if (markerIndex === -1) {
				continue;
			}

			const jsonStart = text.indexOf("{", markerIndex);
			if (jsonStart === -1) {
				continue;
			}

			let depth = 0;
			let jsonEnd = -1;
			for (let i = jsonStart; i < text.length; i += 1) {
				const char = text[i];
				if (char === "{") {
					depth += 1;
				} else if (char === "}") {
					depth -= 1;
					if (depth === 0) {
						jsonEnd = i + 1;
						break;
					}
				}
			}

			if (jsonEnd === -1) {
				continue;
			}

			try {
				return JSON.parse(text.slice(jsonStart, jsonEnd));
			} catch (error) {
				return null;
			}
		}

		return null;
	};

	const getTotalFromDom = () => {
		if (currentContext === CONTEXT.WATCH) {
			const root =
				currentRenderer && currentRenderer.isConnected
					? currentRenderer
					: null;
			const stats = root ? root.querySelector("#stats") : null;
			if (stats) {
				return parseTotalFromText(stats.textContent || "");
			}
		}

		const stats = document.querySelector(
			"ytd-playlist-sidebar-primary-info-renderer #stats"
		);
		if (!stats) {
			return { total: null, approx: false };
		}

		return parseTotalFromText(stats.textContent || "");
	};

	const resolveTotalCount = () => {
		if (loadState.total !== null) {
			return;
		}

		if (!loadState.totalChecked) {
			const initialData = getInitialDataFromPage();
			const parsed = findTotalInInitialData(initialData);
			if (parsed.total) {
				loadState.total = parsed.total;
				loadState.totalApprox = parsed.approx;
				return;
			}
			loadState.totalChecked = true;
		}

		const domParsed = getTotalFromDom();
		if (domParsed.total) {
			loadState.total = domParsed.total;
			loadState.totalApprox = domParsed.approx;
		}
	};

	const updateCount = (value) => {
		if (!ui) {
			return;
		}

		ui.count.textContent = String(value);
	};

	const updateStatus = () => {
		if (!ui) {
			return;
		}

		const { loaded, total, totalApprox } = loadState;
		if (typeof total === "number" && total > 0) {
			const prefix = totalApprox ? "~" : "";
			ui.status.textContent = `${loaded} / ${prefix}${total}`;
			return;
		}

		ui.status.textContent = `${loaded}`;
	};

	const updateLoadControls = () => {
		if (!ui) {
			return;
		}

		const total = loadState.total;
		const isComplete =
			total !== null && typeof total === "number" && loadState.loaded >= total;

		ui.loadButton.disabled = loadState.isLoading || isComplete;
		ui.loadButton.setAttribute("aria-busy", String(loadState.isLoading));
		ui.stopButton.hidden = !loadState.isLoading;
	};

	const updateLoadedState = () => {
		// In fast mode the index is the full playlist; the DOM only holds the rows
		// YouTube has rendered, so report the fetched count instead.
		loadState.loaded = loadState.fastLoaded
			? playlistIndex.length
			: getVideoItems().length;
		resolveTotalCount();
		updateStatus();
		updateLoadControls();
	};

	const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	const isWindowScrollContainer = (container) =>
		!container ||
		container === document.documentElement ||
		container === document.body;

	const waitForNewItems = (contents, previousCount, timeoutMs) =>
		new Promise((resolve) => {
			if (!contents) {
				resolve(previousCount);
				return;
			}

			let done = false;
			const observer = new MutationObserver(() => {
				const current = getVideoItems().length;
				if (current > previousCount) {
					done = true;
					observer.disconnect();
					resolve(current);
				}
			});

			observer.observe(contents, {
				childList: true,
				subtree: true,
			});

			setTimeout(() => {
				if (done) {
					return;
				}
				observer.disconnect();
				resolve(getVideoItems().length);
			}, timeoutMs);
		});

	// Fallback loader: coax YouTube into rendering more rows by scrolling and
	// waiting for new DOM nodes. `until` lets callers (e.g. revealEntry) stop as
	// soon as a specific row has rendered instead of loading the whole list.
	const scrollLoadAll = async (options = {}) => {
		const { until } = options;
		// Never scroll-load while the fast API loader is active — the two must
		// never run at the same time.
		if (loadState.isLoading || loadState.fastInProgress || !currentParts || !ui) {
			return;
		}

		const { contents, scrollContainer } = currentParts;

		const gen = loadGeneration;
		const startUrl = window.location.href;
		// True when a navigation/reset happened mid-load; the loop must abort
		// without touching state, because a newer setup() owns it now.
		const isStale = () =>
			gen !== loadGeneration || window.location.href !== startUrl;

		loadState.isLoading = true;
		loadState.stopRequested = false;
		loadState.noGrowthStreak = 0;
		updateLoadedState();

		if (until && until()) {
			loadState.isLoading = false;
			updateLoadedState();
			return;
		}

		const maxNoGrowth = 15;
		while (!loadState.stopRequested) {
			if (isStale()) {
				return;
			}
			const items = getVideoItems();
			const domCount = items.length;

			// When loading the whole list, stop once the DOM has every video.
			// When seeking a specific row (`until`), let the predicate decide.
			if (
				!until &&
				loadState.total !== null &&
				typeof loadState.total === "number" &&
				domCount >= loadState.total
			) {
				break;
			}

			const lastItem = items[items.length - 1];
			const spinner = getContinuationItem();

			if (spinner) {
				spinner.scrollIntoView({ behavior: getScrollBehaviorOption(), block: "center" });
			} else if (lastItem) {
				lastItem.scrollIntoView({ behavior: getScrollBehaviorOption(), block: "end" });
			}

			if (isWindowScrollContainer(scrollContainer)) {
				window.scrollTo({
					top: document.documentElement.scrollHeight,
					behavior: getScrollBehaviorOption(),
				});

				await delay(150);
				window.scrollTo({
					top: document.documentElement.scrollHeight - 150,
					behavior: getScrollBehaviorOption(),
				});
				await delay(50);
				window.scrollTo({
					top: document.documentElement.scrollHeight,
					behavior: getScrollBehaviorOption(),
				});
				window.dispatchEvent(new Event("scroll"));
			} else {
				const maxScroll = scrollContainer.scrollHeight;
				scrollContainer.scrollTo({
					top: maxScroll,
					behavior: getScrollBehaviorOption(),
				});

				await delay(150);
				scrollContainer.scrollTo({
					top: Math.max(0, maxScroll - 150),
					behavior: getScrollBehaviorOption(),
				});
				await delay(50);
				scrollContainer.scrollTo({
					top: maxScroll,
					behavior: getScrollBehaviorOption(),
				});
				scrollContainer.dispatchEvent(new Event("scroll", { bubbles: true }));
			}

			const previousCount = domCount;
			const newCount = await waitForNewItems(contents, previousCount, 3000);
			if (isStale()) {
				return;
			}
			updateLoadedState();

			if (newCount <= previousCount) {
				loadState.noGrowthStreak += 1;
			} else {
				loadState.noGrowthStreak = 0;
			}

			if (loadState.stopRequested) {
				break;
			}

			if (until && until()) {
				break;
			}

			if (
				!until &&
				loadState.total !== null &&
				getVideoItems().length >= loadState.total
			) {
				break;
			}

			const currentSpinner = getContinuationItem();
			if (loadState.noGrowthStreak >= 2 && !currentSpinner) {
				break;
			}

			if (loadState.noGrowthStreak >= maxNoGrowth) {
				break;
			}

			await delay(250);
		}

		if (isStale()) {
			return;
		}
		loadState.isLoading = false;
		loadState.stopRequested = false;
		updateLoadedState();
		updateMatches(ui.input.value, { resetIndex: false });
	};

	// --- Fast (API) loader: page-world bridge -------------------------------

	const getRuntime = () =>
		typeof chrome !== "undefined" && chrome.runtime
			? chrome
			: typeof browser !== "undefined" && browser.runtime
			? browser
			: null;

	let pageLoaderInjected = false;
	let pageLoaderReady = false;
	let readyWaiters = [];
	let fastTimer = null;
	let fastFinish = null;

	// Set to true to trace the loading engine in the console (useful if YouTube
	// changes its playlist data format and the fast loader needs diagnosing).
	const YPT_DEBUG = false;
	const ylog = (...args) => {
		if (YPT_DEBUG) {
			console.log("[YT-PS]", ...args);
		}
	};

	const flushReadyWaiters = () => {
		const waiters = readyWaiters;
		readyWaiters = [];
		waiters.forEach((fn) => fn());
	};

	// Resolves once we've received any message from pageLoader.js (proof it is
	// loaded and the bridge works), or after a timeout. Prevents the first
	// "load" command from being lost if the page-world script hasn't finished
	// loading yet.
	const waitForLoaderReady = (timeoutMs) =>
		new Promise((resolve) => {
			if (pageLoaderReady) {
				resolve(true);
				return;
			}
			let done = false;
			const finish = (value) => {
				if (done) {
					return;
				}
				done = true;
				resolve(value);
			};
			readyWaiters.push(() => finish(true));
			setTimeout(() => finish(false), timeoutMs);
		});

	const sendLoaderCmd = (type) => {
		try {
			window.dispatchEvent(
				new CustomEvent("ypt-loader-cmd", {
					detail: JSON.stringify({ type }),
				})
			);
		} catch (error) {
			// ignore
		}
	};

	// Inject pageLoader.js into the page's main world once per page load and
	// start listening for its messages. Survives SPA navigation (the content
	// script is not reloaded), so later loads just re-send commands.
	const ensurePageLoaderInjected = () => {
		if (pageLoaderInjected) {
			return;
		}
		const api = getRuntime();
		if (!api || !api.runtime || !api.runtime.getURL) {
			return;
		}
		pageLoaderInjected = true;
		window.addEventListener("ypt-loader-msg", onLoaderMessage);
		try {
			const url = api.runtime.getURL("pageLoader.js");
			const script = document.createElement("script");
			let src = url;
			try {
				if (window.trustedTypes && window.trustedTypes.createPolicy) {
					const policy = window.trustedTypes.createPolicy("ypt-loader-url", {
						createScriptURL: (value) => value,
					});
					src = policy.createScriptURL(url);
				}
			} catch (ttError) {
				src = url;
			}
			script.src = src;
			script.async = false;
			(document.head || document.documentElement).appendChild(script);
			script.remove();
		} catch (error) {
			pageLoaderInjected = false;
		}
	};

	const FAST_TIMEOUT_MS = 30000;

	const armFastTimeout = () => {
		clearTimeout(fastTimer);
		fastTimer = setTimeout(() => {
			if (fastFinish) {
				fastFinish(false);
			}
		}, FAST_TIMEOUT_MS);
	};

	const handleFastDone = (msg) => {
		// Ignore stale messages that arrive after we already gave up (e.g. a
		// continuation that resolved after the timeout). Otherwise a late result
		// could mutate state while the scroll fallback is running.
		if (!loadState.fastInProgress) {
			return;
		}
		const videos = Array.isArray(msg.videos) ? msg.videos : [];

		// Only fall back to scrolling when the fast result is genuinely broken:
		// either the loader reported it followed continuations but parsed no videos
		// (an unrecognized item shape), or the count is grossly short of the total
		// (< 50%). A modest shortfall is normal — deleted/private videos count
		// toward the playlist total but aren't returned by the API.
		const realTotal = typeof msg.total === "number" ? msg.total : null;
		const grosslyShort = realTotal && videos.length < realTotal * 0.5;
		if (msg.parseLikelyFailed || grosslyShort) {
			ylog(
				"fast: unusable (count", videos.length, "of", realTotal,
				"parseFailed", !!msg.parseLikelyFailed, ") -> fallback"
			);
			playlistIndex = [];
			loadState.fastLoaded = false;
			if (fastFinish) {
				fastFinish(false);
			}
			return;
		}

		playlistIndex = videos.map((video, i) => ({
			videoId: video.videoId,
			title: video.title || "",
			channel: video.channel || "",
			index: typeof video.index === "number" ? video.index : i,
			node: null,
		}));
		loadState.fastLoaded = playlistIndex.length > 0;
		if (realTotal) {
			loadState.total = realTotal;
			loadState.totalChecked = true;
		}
		refreshNodeMap();
		updateLoadedState();
		if (ui) {
			updateMatches(ui.input.value, { resetIndex: false });
		}
		ylog("fast: done, indexed", playlistIndex.length);
		if (fastFinish) {
			fastFinish(loadState.fastLoaded);
		}
	};

	const handleFastError = (msg) => {
		if (msg && msg.loggedIn === false) {
			loadState.isLoggedIn = false;
			loadState.loginKnown = true;
		}
		if (!loadState.fastInProgress) {
			return;
		}
		if (fastFinish) {
			fastFinish(false);
		}
	};

	function onLoaderMessage(event) {
		let msg;
		try {
			msg = JSON.parse(event.detail);
		} catch (error) {
			return;
		}
		if (!msg || !msg.type) {
			return;
		}

		// Any message proves the page-world loader is live and the bridge works.
		if (!pageLoaderReady) {
			pageLoaderReady = true;
			ylog("pageLoader ready (first message:", msg.type + ")");
			flushReadyWaiters();
		}
		ylog("recv", msg.type, msg.type === "progress" ? msg.loaded : "");

		if (msg.type === "login") {
			loadState.isLoggedIn = !!msg.loggedIn;
			loadState.loginKnown = true;
			return;
		}

		if (msg.type === "progress") {
			if (loadState.fastInProgress) {
				armFastTimeout();
				if (typeof msg.loaded === "number") {
					loadState.loaded = msg.loaded;
				}
				if (msg.total) {
					loadState.total = msg.total;
				}
				updateStatus();
				updateLoadControls();
			}
			return;
		}

		if (msg.type === "done") {
			handleFastDone(msg);
			return;
		}

		if (msg.type === "error") {
			handleFastError(msg);
		}
	}

	// Resolves true if the fast loader returned a usable index, false otherwise
	// (not logged in, internals unavailable, timeout) so the caller can fall back.
	const fastLoadAll = async () => {
		if (currentContext !== CONTEXT.BROWSE) {
			ylog("fast: skip (not browse context)");
			return false;
		}
		ensurePageLoaderInjected();
		if (!pageLoaderInjected) {
			ylog("fast: skip (loader injection failed)");
			return false;
		}

		// Wait for the page-world loader to be alive before sending the command,
		// otherwise the very first "load" can be dropped before it starts listening.
		const ready = await waitForLoaderReady(8000);
		ylog("fast: loader ready?", ready);

		return await new Promise((resolve) => {
			loadState.fastInProgress = true;
			loadState.isLoading = true;
			loadState.stopRequested = false;
			updateLoadControls();

			let settled = false;
			fastFinish = (value) => {
				if (settled) {
					return;
				}
				settled = true;
				clearTimeout(fastTimer);
				fastFinish = null;
				loadState.fastInProgress = false;
				loadState.isLoading = false;
				updateLoadedState();
				ylog("fast: finished, success?", value);
				resolve(value);
			};

			armFastTimeout();
			sendLoaderCmd("load");
		});
	};

	// Engine selection. On the playlist page we always attempt the fast API
	// loader first (unless the user forced "Classic scroll"). The page-world
	// loader is the authority on login: it checks yt.config_.LOGGED_IN at the
	// moment of the request (when config is ready) and replies with an error if
	// the user is signed out, so we never need a flaky client-side login guess.
	// Only on a genuine failure do we fall back to scrolling.
	const loadAll = async () => {
		if (loadState.isLoading || loadState.fastInProgress) {
			return;
		}
		const method = settingsState.loadingMethod || "auto";
		const wantsFast =
			method !== "scroll" && currentContext === CONTEXT.BROWSE;
		ylog("loadAll: method=", method, "context=", currentContext, "wantsFast=", wantsFast);

		if (wantsFast) {
			const result = await fastLoadAll();
			if (result === true) {
				return;
			}
			if (result === "aborted") {
				// Navigation/reset happened mid-load; the new page's setup owns
				// the state now — do not scroll-load it.
				ylog("loadAll: fast aborted by navigation");
				return;
			}
			// Fast path genuinely failed (signed out, internals unavailable, or
			// timeout). Make sure no page-world fetch is left running before
			// scroll-loading.
			ylog("loadAll: fast failed -> falling back to scroll");
			sendLoaderCmd("cancel");
		}
		await scrollLoadAll();
	};

	const updateNavigationState = (hasQuery) => {
		const hasMatches = searchState.matches.length > 0;
		const disabled = !hasQuery || !hasMatches;
		ui.prevButton.disabled = disabled;
		ui.nextButton.disabled = disabled;
		ui.prevButton.setAttribute("aria-disabled", String(disabled));
		ui.nextButton.setAttribute("aria-disabled", String(disabled));
	};

	// Highlights the active match's row if it is currently rendered. Returns the
	// node when available, otherwise null (fast-mode match not yet in the DOM).
	const setActiveMatch = () => {
		if (searchState.index < 0) {
			return null;
		}

		const entry = searchState.matches[searchState.index];
		if (!entry) {
			return null;
		}

		if (entry.node && entry.node.isConnected) {
			entry.node.classList.add(ACTIVE_CLASS);
			return entry.node;
		}
		return null;
	};

	const updateMatches = (query, options) => {
		if (!ui) {
			return;
		}

		const normalized = query.trim().toLowerCase();

		searchState.query = query;
		searchState.matches = [];
		searchState.index = -1;

		let actualMode = settingsState.searchMode;
		let matchQuery = normalized;

		// Power Search logic using only '@' prefix to trigger channel search
		if (normalized.startsWith("@")) {
			actualMode = "channels";
			matchQuery = normalized.slice(1).trim();
		}

		// If query is empty OR if power search mode is triggered but the query is only '@' (empty channel name query)
		if (normalized.length === 0 || (normalized === "@" && matchQuery.length === 0)) {
			clearHighlights();
			updateCount("");
			updateNavigationState(false);
			return;
		}

		// Search runs over the full playlist index (every fetched video in fast
		// mode, or the rendered rows otherwise). Highlights are applied to rows
		// that are currently in the DOM; off-DOM matches still count and become
		// highlighted once their row renders.
		const entries = getEntries();
		clearHighlights();

		for (const entry of entries) {
			const titleText = (entry.title || "").toLowerCase();
			const channelText = (entry.channel || "").toLowerCase();

			let isMatch = false;
			if (actualMode === "titles") {
				isMatch = titleText.includes(matchQuery);
			} else if (actualMode === "channels") {
				isMatch = channelText.includes(matchQuery);
			} else if (actualMode === "both") {
				isMatch = titleText.includes(matchQuery) || channelText.includes(matchQuery);
			}

			if (isMatch) {
				searchState.matches.push(entry);
				if (entry.node && entry.node.isConnected) {
					entry.node.classList.add(HIGHLIGHT_CLASS);
				}
			}
		}

		if (searchState.matches.length === 0) {
			updateCount("0");
			updateNavigationState(true);
			return;
		}

		if (
			options?.resetIndex ||
			searchState.index < 0 ||
			searchState.index >= searchState.matches.length
		) {
			searchState.index = 0;
		}

		setActiveMatch();
		updateCount(searchState.matches.length);
		updateNavigationState(true);
	};

	// Scroll to and highlight a match. If the match's row isn't rendered yet
	// (fast mode, deep in the list), scroll-load just far enough to render it.
	const revealEntry = async (entry) => {
		if (entry.node && entry.node.isConnected) {
			entry.node.classList.add(ACTIVE_CLASS);
			entry.node.scrollIntoView({
				behavior: getScrollBehaviorOption(),
				block: "center",
			});
			return;
		}

		if (loadState.fastLoaded && currentContext === CONTEXT.BROWSE) {
			await scrollLoadAll({
				until: () => {
					refreshNodeMap();
					return videoNodeMap.has(entry.videoId);
				},
			});
			refreshNodeMap();
			const node = videoNodeMap.get(entry.videoId);
			if (node) {
				entry.node = node;
				node.classList.add(HIGHLIGHT_CLASS);
				node.classList.add(ACTIVE_CLASS);
				node.scrollIntoView({
					behavior: getScrollBehaviorOption(),
					block: "center",
				});
			}
		}
	};

	const stepMatch = (direction) => {
		if (searchState.matches.length === 0) {
			return;
		}

		const total = searchState.matches.length;
		searchState.index =
			(searchState.index + direction + total) % total;

		for (const item of getVideoItems()) {
			item.classList.remove(ACTIVE_CLASS);
		}
		revealEntry(searchState.matches[searchState.index]);
	};

	const attachListeners = () => {
		const { input, prevButton, nextButton, loadButton, stopButton } = ui;

		if (input.dataset.yptListenerAttached !== "true") {
			input.addEventListener("input", () => {
				clearTimeout(inputDebounceTimer);
				inputDebounceTimer = setTimeout(() => {
					updateMatches(input.value, { resetIndex: true });
				}, 120);
			});

			input.addEventListener("keydown", (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					stepMatch(1);
				}
			});

			input.dataset.yptListenerAttached = "true";
		}

		if (prevButton.dataset.yptListenerAttached !== "true") {
			prevButton.addEventListener("click", () => stepMatch(-1));
			prevButton.dataset.yptListenerAttached = "true";
		}

		if (nextButton.dataset.yptListenerAttached !== "true") {
			nextButton.addEventListener("click", () => stepMatch(1));
			nextButton.dataset.yptListenerAttached = "true";
		}

		if (loadButton.dataset.yptListenerAttached !== "true") {
			loadButton.addEventListener("click", () => {
				loadAll();
			});
			loadButton.dataset.yptListenerAttached = "true";
		}

		if (stopButton.dataset.yptListenerAttached !== "true") {
			stopButton.addEventListener("click", () => {
				loadState.stopRequested = true;
				if (loadState.fastInProgress) {
					sendLoaderCmd("cancel");
				}
			});
			stopButton.dataset.yptListenerAttached = "true";
		}
	};

	const observePlaylist = (contents) => {
		if (playlistObserver) {
			playlistObserver.disconnect();
		}

		// YouTube inserts rows in large bursts while loading; recomputing matches
		// on every mutation batch is O(rows) per batch and O(rows²) overall.
		// Trailing-edge debounce collapses each burst into one recompute.
		playlistObserver = new MutationObserver(() => {
			videoNodeMapDirty = true;
			clearTimeout(matchRefreshTimer);
			matchRefreshTimer = setTimeout(() => {
				if (!ui) {
					return;
				}
				updateMatches(ui.input.value, { resetIndex: false });
				updateLoadedState();
			}, 150);
		});

		playlistObserver.observe(contents, {
			childList: true,
			subtree: true,
		});
	};

	const setup = () => {
		const parts = getPlaylistParts();
		if (!parts) {
			return false;
		}

		if (
			parts.renderer !== currentRenderer ||
			parts.context !== currentContext
		) {
			currentRenderer = parts.renderer;
			currentContext = parts.context;
			resetLoadState();
		}
		currentParts = parts;

		ui = ensureSearchBar(parts.renderer, parts.contents, parts);
		updatePlaceholder();

		const bar = document.getElementById(SEARCH_BAR_ID);
		if (bar && parts.context === CONTEXT.BROWSE) {
			bar.classList.toggle("ypt-no-chips", !hasChipFilters());
		}

		attachListeners();
		observePlaylist(parts.contents);
		updateMatches(ui.input.value, { resetIndex: false });
		updateLoadedState();

		// On the playlist page, inject the fast loader and (re-)probe login so the
		// engine choice is ready before the user clicks "Load all".
		if (parts.context === CONTEXT.BROWSE) {
			ensurePageLoaderInjected();
			sendLoaderCmd("probe");
		}

		if (
			settingsState.autoLoadAll &&
			!loadState.isLoading &&
			!loadState.fastInProgress &&
			!loadState.stopRequested &&
			!loadState.fastLoaded &&
			loadState.loaded < (loadState.total || 9999)
		) {
			setTimeout(() => {
				if (
					settingsState.autoLoadAll &&
					!loadState.isLoading &&
					!loadState.fastInProgress &&
					!loadState.stopRequested &&
					!loadState.fastLoaded
				) {
					loadAll();
				}
			}, 1000);
		}

		return true;
	};

	const queueSetup = (attempt = 0) => {
		if (setupQueued && attempt === 0) {
			return;
		}

		setupQueued = true;
		const delay = attempt === 0 ? 0 : Math.min(100 * Math.pow(2, attempt - 1), 1000);
		const run = () => {
			setupQueued = false;
			const success = setup();
			// If setup failed (renderer not in DOM yet), retry up to 5 times (~3.1s total)
			if (!success && attempt < 5 && isPlaylistUrl()) {
				queueSetup(attempt + 1);
			}
		};
		if (delay === 0) {
			requestAnimationFrame(run);
		} else {
			setTimeout(run, delay);
		}
	};

	const shouldQueueSetup = () => {
		if (!isPlaylistUrl()) {
			return false;
		}

		const parts = getPlaylistParts();
		if (!parts) {
			return false;
		}

		const bar = document.getElementById(SEARCH_BAR_ID);
		if (!bar || !bar.isConnected) {
			return true;
		}

		if (parts.context === CONTEXT.WATCH) {
			if (!isRendererVisible(parts.renderer)) {
				return true;
			}

			if (parts.actionsRow) {
				return bar.parentElement !== parts.actionsRow;
			}

			return !parts.renderer.contains(bar);
		}

		if (parts.context === CONTEXT.BROWSE) {
			return !parts.renderer.contains(bar);
		}

		return false;
	};

	const ensureBootObserver = () => {
		if (bootObserver) {
			return;
		}

		// YouTube mutates the DOM constantly; throttle the (expensive)
		// shouldQueueSetup check to at most once per 250ms, trailing edge.
		bootObserver = new MutationObserver(() => {
			if (bootCheckScheduled) {
				return;
			}
			bootCheckScheduled = true;
			setTimeout(() => {
				bootCheckScheduled = false;
				if (shouldQueueSetup()) {
					queueSetup();
				}
			}, 250);
		});

		bootObserver.observe(document.documentElement, {
			childList: true,
			subtree: true,
		});
	};

	const waitForPlaylist = () => {
		if (!isPlaylistUrl()) {
			return;
		}

		setup();
		ensureBootObserver();
	};

	window.addEventListener("yt-navigate-finish", () => {
		waitForPlaylist();
	});

	window.addEventListener("yt-page-data-updated", () => {
		waitForPlaylist();
	});

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", waitForPlaylist, {
			once: true,
		});
	} else {
		waitForPlaylist();
	}
})();
