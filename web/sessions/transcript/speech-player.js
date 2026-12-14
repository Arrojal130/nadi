/**
 * Global Read aloud player: one persistent <audio> element decoupled from component mount/unmount.
 * Uses native HLS (.m3u8 EVENT) on Safari/iOS and progressive seekable MP3 via MediaSource on Chrome/Firefox.
 */

function makeJobId() {
    const raw =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
            : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

    return `tts_${raw}`;
}

export function targetKey(target) {
    if (target.test) {
        return "test";
    }

    if (target.groupId !== undefined) {
        return `g:${target.groupId}:${target.messageId}`;
    }

    return `s:${target.sessionId}:${target.entryId}`;
}

function targetQuery(target) {
    const params = new URLSearchParams();

    if (target.test) {
        params.set("test", "1");
    } else if (target.groupId !== undefined) {
        params.set("group", String(target.groupId));
        params.set("message", String(target.messageId));
    } else {
        params.set("session", String(target.sessionId));
        params.set("entry", String(target.entryId));
    }

    return params.toString();
}

function selectMode(audio) {
    const canHls = audio.canPlayType("application/vnd.apple.mpegurl") !== "";
    const hasMseMp3 =
        typeof MediaSource !== "undefined" &&
        typeof MediaSource.isTypeSupported === "function" &&
        MediaSource.isTypeSupported("audio/mpeg");

    if (canHls && !hasMseMp3) {
        return "hls";
    }

    if (hasMseMp3) {
        return "mse";
    }

    return "sequential";
}

function configureAudioSession() {
    if ("audioSession" in navigator && navigator.audioSession) {
        try {
            navigator.audioSession.type = "playback";
        } catch {
            // Browser rejected or does not permit changing audioSession.type.
        }
    }
}

function setMediaPlaybackState(state) {
    if (!("mediaSession" in navigator)) {
        return;
    }

    try {
        navigator.mediaSession.playbackState = state;
    } catch {
        // Ignore unsupported playbackState updates.
    }
}

async function readErrorMessage(response, fallback) {
    try {
        const body = await response.json();

        if (typeof body?.error === "string" && body.error.trim() !== "") {
            return body.error;
        }
    } catch {
        // Response was not JSON.
    }

    return fallback;
}

function waitForEvent(target, eventName, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new DOMException("Aborted", "AbortError"));

            return;
        }

        const onEvent = () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        };

        const onAbort = () => {
            target.removeEventListener(eventName, onEvent);
            reject(new DOMException("Aborted", "AbortError"));
        };

        target.addEventListener(eventName, onEvent, { once: true });
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

const IDLE = { phase: "idle", status: null, error: null };
const BUSY_POLL_MS = 1_500;

export function createSpeechPlayer() {
    /** @type {HTMLAudioElement | null} */
    let audio = null;
    /** @type {{ key: string, jobId: string, controller: AbortController, objectUrls: string[], mode: string, srcUrl: string, pollTimer: ReturnType<typeof setInterval> | null, waiting: boolean } | null} */
    let active = null;
    const states = new Map();
    const listeners = new Map();

    function notify(key, next) {
        if (next.phase === "idle") {
            states.delete(key);
        } else {
            states.set(key, next);
        }

        const subs = listeners.get(key);

        if (!subs) {
            return;
        }

        for (const listener of subs) {
            listener(next);
        }
    }

    function ensureAudio() {
        if (audio !== null) {
            return audio;
        }

        audio = document.createElement("audio");
        audio.playsInline = true;
        audio.preload = "auto";

        audio.addEventListener("playing", () => {
            if (!active) {
                return;
            }

            stopBusyPoll(active);
            notify(active.key, { phase: "playing", status: null, error: null });
            setMediaPlaybackState("playing");
        });

        audio.addEventListener("pause", () => {
            if (active && !audio.ended) {
                setMediaPlaybackState("paused");
            }
        });

        audio.addEventListener("ended", () => {
            if (!active || active.mode === "sequential") {
                return;
            }

            const finished = active;

            cleanupAudio(finished, false);
            notify(finished.key, { phase: "done", status: null, error: null });
        });

        audio.addEventListener("error", () => {
            if (!active || !audio.src || audio.src !== active.srcUrl) {
                return;
            }

            const failed = active;

            if (failed.mode === "hls") {
                void reportHlsFailure(failed);
            } else {
                failSession(failed, new Error("Could not decode the audio stream."));
            }
        });

        return audio;
    }

    function configureMediaSession(title, el) {
        if (!("mediaSession" in navigator)) {
            return;
        }

        try {
            if (typeof MediaMetadata === "function") {
                navigator.mediaSession.metadata = new MediaMetadata({
                    title: title || "Read aloud",
                    artist: "Nadi",
                });
            }

            navigator.mediaSession.setActionHandler("play", () => {
                void el.play().catch(() => {});
            });
            navigator.mediaSession.setActionHandler("pause", () => {
                el.pause();
            });
            navigator.mediaSession.setActionHandler("stop", () => {
                stop();
            });
        } catch {
            // Some browsers reject individual Media Session actions.
        }
    }

    function stopBusyPoll(session) {
        if (session.pollTimer !== null) {
            clearInterval(session.pollTimer);
            session.pollTimer = null;
        }
    }

    function startBusyPoll(session) {
        stopBusyPoll(session);
        session.pollTimer = setInterval(async () => {
            if (active !== session || session.controller.signal.aborted) {
                stopBusyPoll(session);

                return;
            }

            try {
                const res = await fetch(
                    `/api/tts/jobs/${encodeURIComponent(session.jobId)}/status`,
                    { signal: session.controller.signal, cache: "no-store" },
                );

                if (!res.ok || active !== session) {
                    return;
                }

                const info = await res.json();
                const waiting = Boolean(info?.busy);

                if (waiting !== session.waiting && states.get(session.key)?.phase === "loading") {
                    session.waiting = waiting;
                    notify(session.key, {
                        phase: "loading",
                        status: waiting ? "Waiting for speech service…" : "Preparing audio…",
                        error: null,
                    });
                }
            } catch {
                // Ignore transient status poll errors while synthesis is still running.
            }
        }, BUSY_POLL_MS);
    }

    function cleanupAudio(session, notifyServer, replacing = false) {
        if (active === session) {
            active = null;
        }

        stopBusyPoll(session);
        session.controller.abort();

        if (audio !== null) {
            audio.pause();

            if (!replacing) {
                audio.removeAttribute("src");
                audio.load();
            }
        }

        for (const url of session.objectUrls) {
            URL.revokeObjectURL(url);
        }

        session.objectUrls.length = 0;
        setMediaPlaybackState("none");

        if (notifyServer) {
            void fetch(`/api/tts/jobs/${encodeURIComponent(session.jobId)}/stop`, {
                method: "POST",
                headers: { "x-nadi": "1" },
                keepalive: true,
            }).catch(() => {});
        }
    }

    async function reportHlsFailure(session) {
        let message = "Could not play audio.";

        try {
            const res = await fetch(`/api/tts/jobs/${encodeURIComponent(session.jobId)}/status`, {
                cache: "no-store",
            });

            if (res.ok) {
                const status = await res.json();

                if (typeof status?.error === "string" && status.error !== "") {
                    message = status.error;
                }
            }
        } catch {
            // Keep default message if status check fails.
        }

        if (active !== session) {
            return;
        }

        cleanupAudio(session, true);
        notify(session.key, { phase: "error", status: null, error: message });
    }

    function failSession(session, error) {
        if (active !== session || session.controller.signal.aborted) {
            return;
        }

        const message =
            error instanceof Error && error.message
                ? error.message
                : "Could not play audio from the read-aloud service.";

        cleanupAudio(session, true);
        notify(session.key, { phase: "error", status: null, error: message });
    }

    async function runMse(session, el, query) {
        const ms = new MediaSource();
        const url = URL.createObjectURL(ms);

        session.objectUrls.push(url);
        el.src = url;
        session.srcUrl = el.src;

        // Start playback synchronously inside the tap gesture.
        const initialPlay = el.play();

        if (initialPlay) {
            void initialPlay.catch((err) => {
                if (
                    active === session &&
                    !session.controller.signal.aborted &&
                    err?.name !== "AbortError"
                ) {
                    failSession(session, err);
                }
            });
        }

        try {
            await waitForEvent(ms, "sourceopen", session.controller.signal);

            const buffer = ms.addSourceBuffer("audio/mpeg");

            try {
                buffer.mode = "sequence";
            } catch {
                // Keep default mode if sequence is unsupported.
            }

            let total = 1;

            for (let idx = 0; idx < total; idx += 1) {
                if (session.controller.signal.aborted || active !== session) {
                    return;
                }

                const qs = idx === 0 ? `?${query}` : "";
                const res = await fetch(
                    `/api/tts/jobs/${encodeURIComponent(session.jobId)}/part/${idx}.mp3${qs}`,
                    { signal: session.controller.signal, cache: "no-store" },
                );

                if (!res.ok) {
                    throw new Error(
                        await readErrorMessage(res, `Speech request failed (${res.status}).`),
                    );
                }

                const headerTotal = Number(res.headers.get("x-tts-total"));

                if (Number.isInteger(headerTotal) && headerTotal > 0) {
                    total = headerTotal;
                }

                const bytes = await res.arrayBuffer();

                if (session.controller.signal.aborted || active !== session) {
                    return;
                }

                if (buffer.updating) {
                    await waitForEvent(buffer, "updateend", session.controller.signal);
                }

                buffer.appendBuffer(bytes);
                await waitForEvent(buffer, "updateend", session.controller.signal);

                if (
                    idx === 0 &&
                    el.paused &&
                    active === session &&
                    !session.controller.signal.aborted
                ) {
                    const resumePlay = el.play();

                    if (resumePlay) {
                        void resumePlay.catch((err) => {
                            if (
                                active === session &&
                                !session.controller.signal.aborted &&
                                err?.name !== "AbortError"
                            ) {
                                failSession(session, err);
                            }
                        });
                    }
                }
            }

            if (
                ms.readyState === "open" &&
                active === session &&
                !session.controller.signal.aborted
            ) {
                if (buffer.updating) {
                    await waitForEvent(buffer, "updateend", session.controller.signal);
                }

                ms.endOfStream();
            }
        } catch (error) {
            failSession(session, error);
        }
    }

    async function runSequential(session, el, query) {
        try {
            let total = 1;

            for (let idx = 0; idx < total; idx += 1) {
                if (session.controller.signal.aborted || active !== session) {
                    return;
                }

                const qs = idx === 0 ? `?${query}` : "";
                const res = await fetch(
                    `/api/tts/jobs/${encodeURIComponent(session.jobId)}/part/${idx}.mp3${qs}`,
                    { signal: session.controller.signal, cache: "no-store" },
                );

                if (!res.ok) {
                    throw new Error(
                        await readErrorMessage(res, `Speech request failed (${res.status}).`),
                    );
                }

                const headerTotal = Number(res.headers.get("x-tts-total"));

                if (Number.isInteger(headerTotal) && headerTotal > 0) {
                    total = headerTotal;
                }

                const blobUrl = URL.createObjectURL(await res.blob());

                session.objectUrls.push(blobUrl);
                el.src = blobUrl;
                session.srcUrl = el.src;
                await el.play();
                await waitForEvent(el, "ended", session.controller.signal);
            }

            if (active === session) {
                cleanupAudio(session, false);
                notify(session.key, { phase: "done", status: null, error: null });
            }
        } catch (error) {
            failSession(session, error);
        }
    }

    function stop(onlyKey, replacing = false) {
        if (!active) {
            return;
        }

        if (onlyKey !== undefined && active.key !== onlyKey) {
            return;
        }

        const prev = active;

        cleanupAudio(prev, true, replacing);
        notify(prev.key, IDLE);
    }

    function toggle(target, title) {
        const key = targetKey(target);

        if (active?.key === key) {
            stop(key);

            return;
        }

        stop(undefined, true);
        configureAudioSession();

        const el = ensureAudio();
        const mode = selectMode(el);
        const session = {
            key,
            jobId: makeJobId(),
            controller: new AbortController(),
            objectUrls: [],
            mode,
            srcUrl: "",
            pollTimer: null,
            waiting: false,
        };

        active = session;
        configureMediaSession(title, el);
        notify(key, { phase: "loading", status: "Preparing audio…", error: null });
        startBusyPoll(session);

        const query = targetQuery(target);

        if (mode === "hls") {
            el.src = `/api/tts/jobs/${encodeURIComponent(session.jobId)}/playlist.m3u8?${query}`;
            session.srcUrl = el.src;
            const p = el.play();

            if (p) {
                void p.catch((err) => {
                    if (
                        active === session &&
                        !session.controller.signal.aborted &&
                        err?.name !== "AbortError"
                    ) {
                        void reportHlsFailure(session);
                    }
                });
            }

            return;
        }

        if (mode === "mse") {
            void runMse(session, el, query);

            return;
        }

        void runSequential(session, el, query);
    }

    function subscribe(key, listener) {
        let subs = listeners.get(key);

        if (!subs) {
            subs = new Set();
            listeners.set(key, subs);
        }

        subs.add(listener);
        listener(states.get(key) ?? IDLE);

        return () => {
            subs.delete(listener);

            if (subs.size === 0) {
                listeners.delete(key);
            }
        };
    }

    function getState(key) {
        return states.get(key) ?? IDLE;
    }

    return { toggle, stop, subscribe, getState };
}

export const speechPlayer = createSpeechPlayer();
