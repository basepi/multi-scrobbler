import dayjs from "dayjs";
import EventEmitter from "events";
import {
    AcceptableTemporalDuringReference,
    PlayObject,
    PlayObjectLifecycleless,
    SCROBBLE_TS_SOC_END,
    TA_CLOSE,
    TA_DURING,
    TA_EXACT,
    TA_FUZZY,
} from "../../core/Atomic.js";
import {
    FormatPlayObjectOptions,
    InternalConfig,
    NO_USER,
    PlayerStateDataMaybePlay,
    REPORTED_PLAYER_STATUSES,
    ReportedPlayerStatus,
} from "../common/infrastructure/Atomic.js";
import { RoonSourceConfig } from "../common/infrastructure/config/source/roon.js";
import { RoonApiAdapter } from "../common/vendor/roon/RoonApiAdapter.js";
import { RoonBrowseItem, RoonNowPlaying, RoonZone } from "../common/vendor/roon/interfaces.js";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.js";
import { isPortReachable } from "../utils/NetworkUtils.js";
import { hashObject } from "../utils/StringUtils.js";
import { getFirstNonEmptyString, isDebugMode } from "../utils.js";
import { normalizeStr, parseArtistCredits, parseArrayFromMaybeString } from "../utils/StringUtils.js";
import { comparePlayTemporally, hasAcceptableTemporalAccuracy } from "../utils/TimeUtils.js";
import { MemoryPositionalSource } from "./MemoryPositionalSource.js";
import { RecentlyPlayedOptions } from "./AbstractSource.js";

const ZONE_TO_PLAYER_STATE: Record<string, ReportedPlayerStatus> = {
    playing: REPORTED_PLAYER_STATUSES.playing,
    paused: REPORTED_PLAYER_STATUSES.paused,
    loading: REPORTED_PLAYER_STATUSES.playing,
    stopped: REPORTED_PLAYER_STATUSES.stopped,
}

const waitToPairMs = 5000;
const defaultHistoryBrowsePath = ['My Stuff', 'History'];
const defaultHistoryCheckInterval = 30;
const defaultHistoryFetchCount = 100;

interface RoonHistoryEntry {
    entryId: string
    item: RoonBrowseItem
    play?: PlayObject
}

export default class RoonApiSource extends MemoryPositionalSource {
    declare config: RoonSourceConfig;

    roon?: RoonApiAdapter;
    workingCredsPath: string;
    appVersion: string;
    zoneNamesAllow: string[] = [];
    zoneNamesBlock: string[] = [];
    logFilterFailure: false | 'debug' | 'warn';
    loggedZonePayloads: Set<string> = new Set();
    loggedHistoryPayloads: Set<string> = new Set();
    historyScrobbling = true;
    historyCheckInterval = defaultHistoryCheckInterval;
    historyBrowsePath: string[] = [...defaultHistoryBrowsePath];
    lastHistoryCheckAt?: dayjs.Dayjs;
    historyReference: string[] = [];
    historyFailuresSuppressed = false;
    browseTreeLogged = false;

    constructor(name: string, config: RoonSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        const {
            data: {
                interval = 5,
                ...rest
            } = {}
        } = config;
        super('roon', name, {...config, data: {...rest, interval}}, internal, emitter);
        this.canPoll = true;
        this.canBacklog = true;
        this.requiresAuth = true;
        this.requiresAuthInteraction = true;
        this.multiPlatform = true;
        this.supportsUpstreamRecentlyPlayed = true;
        this.SCROBBLE_BACKLOG_COUNT = defaultHistoryFetchCount;
        this.appVersion = internal.version;
        this.workingCredsPath = `${this.configDir}/currentCreds-roon-${name}.json`;
    }

    protected configureAdapter() {
        if (this.roon !== undefined) {
            return;
        }

        const {
            data: {
                host,
                port,
                displayName = 'Multi-Scrobbler',
            } = {}
        } = this.config;

        this.roon = new RoonApiAdapter({
            configDir: this.configDir,
            statePath: this.workingCredsPath,
            displayName,
            version: this.appVersion,
            logger: this.logger,
            host,
            port,
        });

        this.roon.on('paired', (core) => {
            this.authed = true;
            this.authFailure = false;
            this.connectionOK = true;
            this.resetHistoryState();
            this.logger.info(`Paired with Roon Core ${core.display_name ?? core.core_id}`);
            if (!this.polling && !this.initializing) {
                this.poll({force: false, notify: false}).catch((e) => this.logger.error(e));
            }
        });

        this.roon.on('unpaired', (core) => {
            this.authed = false;
            this.authFailure = false;
            this.connectionOK = false;
            this.resetHistoryState();
            if (this.polling) {
                this.doStopPolling(`Roon Core ${core.display_name ?? core.core_id} unpaired`);
            }
        });

        this.roon.on('error', (err) => {
            this.logger.error(err);
        });
    }

    protected async doBuildInitData(): Promise<true | string | undefined> {
        const {
            data: {
                host,
                port,
                interval = 5,
                zoneNamesAllow = [],
                zoneNamesBlock = [],
                historyScrobbling = true,
                historyCheckInterval = defaultHistoryCheckInterval,
                historyBrowsePath = defaultHistoryBrowsePath,
            } = {},
            options: {
                logFilterFailure = (isDebugMode() ? 'debug' : 'warn')
            } = {}
        } = this.config;

        if ((host === undefined) !== (port === undefined)) {
            throw new Error(`'host' and 'port' must either both be defined or both be omitted for discovery mode`);
        }
        if (port !== undefined && Number.isNaN(port)) {
            throw new Error(`'port' was provided but was not a valid number`);
        }

        this.config.data.interval = Math.max(1, interval);
        this.zoneNamesAllow = parseArrayFromMaybeString(zoneNamesAllow, {lower: true});
        this.zoneNamesBlock = parseArrayFromMaybeString(zoneNamesBlock, {lower: true});
        this.historyScrobbling = historyScrobbling !== false;
        this.historyCheckInterval = Math.max(5, historyCheckInterval);
        this.historyBrowsePath = parseArrayFromMaybeString(historyBrowsePath).filter((x) => x.trim() !== '');
        if (logFilterFailure !== false && !['debug', 'warn'].includes(logFilterFailure)) {
            this.logger.warn(`logFilterFailure value of '${logFilterFailure.toString()}' is not valid. Logging will be disabled for filter failures until the config is corrected.`);
            this.logFilterFailure = false;
        } else {
            this.logFilterFailure = logFilterFailure;
        }
        if (this.historyBrowsePath.length === 0) {
            this.historyBrowsePath = [...defaultHistoryBrowsePath];
        }

        this.configureAdapter();

        return host !== undefined && port !== undefined
            ? `Roon direct connection configured for ${host}:${port}`
            : 'Roon discovery configured';
    }

    protected async doCheckConnection(): Promise<true | string | undefined> {
        const {
            host,
            port
        } = this.config.data;

        if (host === undefined || port === undefined) {
            return 'Roon discovery will locate a Core on the local network';
        }

        const reachable = await isPortReachable(port, {host});
        if (!reachable) {
            throw new Error(`Could not reach Roon Core at ${host}:${port}`);
        }
        return true;
    }

    protected doAuthentication = async (): Promise<boolean> => {
        this.configureAdapter();
        this.loggedZonePayloads.clear();
        this.loggedHistoryPayloads.clear();
        this.resetHistoryState();
        const {
            host,
            port,
            displayName = 'Multi-Scrobbler',
        } = this.config.data;
        this.logger.info(host !== undefined && port !== undefined
            ? `Starting Roon authentication for '${displayName}' using direct connection to ${host}:${port}`
            : `Starting Roon authentication for '${displayName}' using local discovery`);
        this.roon.start();

        const paired = await this.roon.waitForPair(waitToPairMs);
        if (!paired) {
            this.logger.info(`Waiting for Roon authorization. In Roon open Settings -> Extensions and enable or pair '${displayName}'.`);
        }
        this.authed = paired;
        return paired;
    }

    onPollPostAuthCheck = async (): Promise<boolean> => this.roon?.isPaired() ?? false

    protected resetHistoryState() {
        this.lastHistoryCheckAt = undefined;
        this.historyReference = [];
        this.historyFailuresSuppressed = false;
        this.browseTreeLogged = false;
    }

    protected shouldPollHistory(force = false) {
        if (!this.historyScrobbling) {
            return false;
        }
        if (force) {
            return true;
        }
        if (this.lastHistoryCheckAt === undefined) {
            return true;
        }
        return dayjs().diff(this.lastHistoryCheckAt, 'second') >= this.historyCheckInterval;
    }

    protected markHistoryFailure(message: string, error?: unknown) {
        if (!this.historyFailuresSuppressed) {
            this.logger.warn(message);
        } else {
            this.logger.debug(message);
        }
        if (error !== undefined && isDebugMode()) {
            this.logger.debug(error);
        }
        this.historyFailuresSuppressed = true;
    }

    protected markHistoryAvailable() {
        if (this.historyFailuresSuppressed) {
            this.logger.info('Roon history browsing recovered');
        }
        this.historyFailuresSuppressed = false;
    }

    protected filterFailed(msg: string) {
        if (this.logFilterFailure === false) {
            return;
        }

        if (this.logFilterFailure === 'warn') {
            this.logger.warn(msg);
            return;
        }
        this.logger.debug(msg);
    }

    protected getZoneName(zone: RoonZone) {
        return zone.display_name ?? zone.zone_id;
    }

    protected getZonePosition(zone: RoonZone) {
        return zone.now_playing?.seek_position ?? zone.seek_position ?? 0;
    }

    protected getHistoryItemTitle(item: RoonBrowseItem) {
        return getFirstNonEmptyString([
            typeof item.title === 'string' ? item.title : undefined,
            typeof item.name === 'string' ? item.name : undefined,
        ]);
    }

    protected getHistoryItemSubtitle(item: RoonBrowseItem) {
        return getFirstNonEmptyString([
            typeof item.subtitle === 'string' ? item.subtitle : undefined,
            typeof item.description === 'string' ? item.description : undefined,
        ]);
    }

    protected parseHumanRelativeDate(value?: string) {
        if (value === undefined) {
            return undefined;
        }
        const trimmed = value.trim();
        if (trimmed === '') {
            return undefined;
        }
        const lowered = trimmed.toLocaleLowerCase();
        if (lowered.startsWith('today')) {
            const replaced = trimmed.replace(/^today/i, dayjs().format('YYYY-MM-DD'));
            const parsed = dayjs(replaced);
            return parsed.isValid() ? parsed : undefined;
        }
        if (lowered.startsWith('yesterday')) {
            const replaced = trimmed.replace(/^yesterday/i, dayjs().subtract(1, 'day').format('YYYY-MM-DD'));
            const parsed = dayjs(replaced);
            return parsed.isValid() ? parsed : undefined;
        }
        return undefined;
    }

    protected parseHistoryDateValue(value: unknown): dayjs.Dayjs | undefined {
        if (value === undefined || value === null) {
            return undefined;
        }
        if (dayjs.isDayjs(value)) {
            return value;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            const parsed = value > 1_000_000_000_000 ? dayjs(value) : dayjs.unix(value);
            return parsed.isValid() ? parsed : undefined;
        }
        if (typeof value !== 'string') {
            return undefined;
        }
        const trimmed = value.trim();
        if (trimmed === '') {
            return undefined;
        }
        if (/^\d{10,13}$/.test(trimmed)) {
            const asNumber = Number.parseInt(trimmed, 10);
            const parsed = trimmed.length === 13 ? dayjs(asNumber) : dayjs.unix(asNumber);
            return parsed.isValid() ? parsed : undefined;
        }
        const relative = this.parseHumanRelativeDate(trimmed);
        if (relative !== undefined) {
            return relative;
        }
        const parsed = dayjs(trimmed);
        return parsed.isValid() ? parsed : undefined;
    }

    protected splitHistorySubtitle(subtitle?: string) {
        if (subtitle === undefined) {
            return [];
        }
        return subtitle
            .split(/\s[•|]\s/)
            .map((x) => x.trim())
            .filter((x) => x !== '');
    }

    protected getHistoryItemDate(item: RoonBrowseItem) {
        const directKeys = [
            'played_at',
            'played_at_utc',
            'play_date',
            'playDate',
            'completed_at',
            'completedAt',
            'last_played_at',
            'lastPlayedAt',
            'datetime',
            'timestamp',
            'time',
            'date',
        ];
        for (const key of directKeys) {
            const parsed = this.parseHistoryDateValue(item[key]);
            if (parsed !== undefined) {
                return parsed;
            }
        }

        for (const part of this.splitHistorySubtitle(this.getHistoryItemSubtitle(item))) {
            const parsed = this.parseHistoryDateValue(part);
            if (parsed !== undefined) {
                return parsed;
            }
        }

        for (const value of Object.values(item)) {
            if (value === null || value === undefined || Array.isArray(value) || typeof value !== 'object') {
                continue;
            }
            for (const nested of Object.values(value)) {
                const parsed = this.parseHistoryDateValue(nested);
                if (parsed !== undefined) {
                    return parsed;
                }
            }
        }

        return undefined;
    }

    protected logHistoryPayload(items: RoonBrowseItem[]) {
        if (!(this.config.options?.logPayload || isDebugMode())) {
            return;
        }

        const summaryHash = hashObject(items);
        if (this.loggedHistoryPayloads.has(summaryHash)) {
            return;
        }

        this.loggedHistoryPayloads.add(summaryHash);
        this.logger.debug(`Roon history payload => ${JSON.stringify(items)}`);
    }

    protected logZonePayload(zone: RoonZone) {
        if (!(this.config.options?.logPayload || isDebugMode())) {
            return;
        }

        const summary = {
            zone_id: zone.zone_id,
            display_name: zone.display_name,
            state: zone.state,
            seek_position: zone.seek_position,
            now_playing: zone.now_playing,
            outputs: (zone.outputs ?? []).map((output) => ({
                output_id: output.output_id,
                display_name: output.display_name,
                state: output.state,
                source_controls: output.source_controls,
            })),
        };
        const summaryHash = hashObject(summary);
        if (this.loggedZonePayloads.has(summaryHash)) {
            return;
        }

        this.loggedZonePayloads.add(summaryHash);
        this.logger.debug(`Roon zone payload => ${JSON.stringify(summary)}`);
    }

    isZoneValid(zone: RoonZone): true | string {
        const zoneName = this.getZoneName(zone);
        const normalizedName = zoneName.toLocaleLowerCase();

        if (this.zoneNamesAllow.length > 0 && !this.zoneNamesAllow.some(x => normalizedName.includes(x))) {
            return `'zoneNamesAllow' does not include a phrase found in ${zoneName}`;
        }
        if (this.zoneNamesBlock.length > 0 && this.zoneNamesBlock.some(x => normalizedName.includes(x))) {
            return `'zoneNamesBlock' includes a phrase found in ${zoneName}`;
        }

        const status = ZONE_TO_PLAYER_STATE[zone.state ?? ''] ?? REPORTED_PLAYER_STATUSES.unknown;
        if (status === REPORTED_PLAYER_STATUSES.stopped) {
            return true;
        }
        if (status === REPORTED_PLAYER_STATUSES.unknown) {
            return 'Zone transport state is unknown';
        }

        const nowPlaying = zone.now_playing;
        if (nowPlaying === undefined) {
            return 'Zone is missing now playing data';
        }

        const track = this.getTrackTitle(nowPlaying);
        const artist = this.getArtistLine(nowPlaying);
        if (track === undefined || artist === undefined) {
            return 'Now playing data did not include track and artist details';
        }
        if (nowPlaying.length === undefined || nowPlaying.length <= 0) {
            return 'Now playing data did not include a finite track length';
        }

        return true;
    }

    protected getTrackTitle(nowPlaying: RoonNowPlaying) {
        return getFirstNonEmptyString([
            nowPlaying.three_line?.line1,
            nowPlaying.two_line?.line1,
            nowPlaying.one_line?.line1,
        ]);
    }

    protected getArtistLine(nowPlaying: RoonNowPlaying) {
        return getFirstNonEmptyString([
            nowPlaying.three_line?.line2,
            nowPlaying.two_line?.line2,
        ]);
    }

    protected getAlbum(nowPlaying: RoonNowPlaying) {
        return getFirstNonEmptyString([
            nowPlaying.three_line?.line3,
        ]);
    }

    protected getTrackId(nowPlaying: RoonNowPlaying) {
        for (const value of [nowPlaying.item_key, nowPlaying.queue_item_id]) {
            if (value === undefined || value === null) {
                continue;
            }
            const normalized = `${value}`.trim();
            if (normalized !== '') {
                return normalized;
            }
        }
        return undefined;
    }

    protected getHistoryTrackId(item: RoonBrowseItem) {
        for (const key of ['track_id', 'trackId', 'item_key', 'queue_item_id']) {
            const value = item[key];
            if (value === undefined || value === null) {
                continue;
            }
            const normalized = `${value}`.trim();
            if (normalized !== '') {
                return normalized;
            }
        }
        return undefined;
    }

    protected logHistoryParseDrop(item: RoonBrowseItem, reason: string) {
        if (this.logFilterFailure === false) {
            return;
        }

        const summary = {
            title: this.getHistoryItemTitle(item),
            subtitle: this.getHistoryItemSubtitle(item),
            item_key: item.item_key,
            hint: item.hint,
        };
        const msg = `Dropping Roon history item because ${reason} => ${JSON.stringify(summary)}`;
        if (this.logFilterFailure === 'warn') {
            this.logger.warn(msg);
            return;
        }
        this.logger.debug(msg);
    }

    protected historyItemToEntry(item: RoonBrowseItem): RoonHistoryEntry | undefined {
        if (item.hint === 'header') {
            return undefined;
        }

        const title = this.getHistoryItemTitle(item);
        const subtitle = this.getHistoryItemSubtitle(item);
        const subtitleParts = this.splitHistorySubtitle(subtitle);
        let playDateCompleted = this.getHistoryItemDate(item);
        const metadataParts = [...subtitleParts];
        if (playDateCompleted !== undefined && metadataParts.length > 0) {
            const lastPart = metadataParts[metadataParts.length - 1];
            if (this.parseHistoryDateValue(lastPart) !== undefined) {
                metadataParts.pop();
            }
        }

        const artistLine = getFirstNonEmptyString([
            typeof item.artist === 'string' ? item.artist : undefined,
            typeof item.artist_name === 'string' ? item.artist_name : undefined,
            metadataParts[0],
        ]);
        const album = getFirstNonEmptyString([
            typeof item.album === 'string' ? item.album : undefined,
            typeof item.album_name === 'string' ? item.album_name : undefined,
            metadataParts.length > 1 ? metadataParts[metadataParts.length - 1] : undefined,
        ]);
        const artistCredits = artistLine !== undefined ? parseArtistCredits(artistLine, true, false) : undefined;
        const artists = [artistCredits?.primary, ...(artistCredits?.secondary ?? [])].filter((x): x is string => x !== undefined);
        const duration = typeof item.duration === 'number' ? item.duration : (typeof item.length === 'number' ? item.length : undefined);
        const trackId = this.getHistoryTrackId(item);

        let play: PlayObject | undefined;
        if (title !== undefined && playDateCompleted !== undefined) {
            const playDate = duration !== undefined ? playDateCompleted.subtract(duration, 'second') : playDateCompleted;
            play = baseFormatPlayObj(item, {
                data: {
                    artists,
                    album,
                    track: title,
                    duration,
                    playDate,
                    playDateCompleted,
                },
                meta: {
                    source: 'Roon',
                    parsedFrom: 'history',
                    mediaType: 'track',
                    trackId,
                    playId: trackId !== undefined ? `${trackId}:${playDateCompleted.unix()}` : `${normalizeStr(title, {keepSingleWhitespace: true})}:${playDateCompleted.unix()}`,
                    deviceId: 'history',
                    scrobbleTsSOC: SCROBBLE_TS_SOC_END,
                }
            });
        } else {
            if (title === undefined) {
                this.logHistoryParseDrop(item, 'track title could not be resolved');
            }
            if (playDateCompleted === undefined) {
                this.logHistoryParseDrop(item, 'completed timestamp could not be resolved');
            }
        }

        const entryId = play?.meta.playId
            ?? `${trackId ?? normalizeStr(title ?? '', {keepSingleWhitespace: true})}:${normalizeStr(subtitle ?? '', {keepSingleWhitespace: true})}:${item.hint ?? ''}`;

        return {
            entryId,
            item,
            play,
        };
    }

    protected getHistoryTemporalOptions(existing: PlayObject) {
        const duration = existing.data.duration ?? 0;
        const duringReferences: AcceptableTemporalDuringReference = ['duration', 'listenedFor', 'range'];
        return {
            fuzzyDiffThreshold: Math.max(15, Math.min(120, duration > 0 ? duration * 0.15 : 30)),
            duringReferences,
        };
    }

    protected isHistoryDuplicate(existing: PlayObject, candidate: PlayObject) {
        if (candidate.meta.parsedFrom !== 'history') {
            return false;
        }
        if (existing.meta.parsedFrom !== 'zone' && existing.meta.parsedFrom !== 'history') {
            return false;
        }

        const existingTrackId = existing.meta.trackId?.trim();
        const candidateTrackId = candidate.meta.trackId?.trim();
        const sameTrackId = existingTrackId !== undefined && candidateTrackId !== undefined && existingTrackId === candidateTrackId;
        const sameTrack = normalizeStr(existing.data.track ?? '', {keepSingleWhitespace: true}) === normalizeStr(candidate.data.track ?? '', {keepSingleWhitespace: true});
        const sameArtists = normalizeStr((existing.data.artists ?? []).join(' '), {keepSingleWhitespace: true}) === normalizeStr((candidate.data.artists ?? []).join(' '), {keepSingleWhitespace: true});
        const albumComparable = existing.data.album !== undefined && candidate.data.album !== undefined;
        const sameAlbum = !albumComparable || normalizeStr(existing.data.album ?? '', {keepSingleWhitespace: true}) === normalizeStr(candidate.data.album ?? '', {keepSingleWhitespace: true});

        if (!(sameTrackId || (sameTrack && sameArtists && sameAlbum))) {
            return false;
        }

        const temporal = comparePlayTemporally(existing, candidate, this.getHistoryTemporalOptions(existing));
        return hasAcceptableTemporalAccuracy(temporal.match, [TA_EXACT, TA_CLOSE, TA_FUZZY, TA_DURING]);
    }

    protected historyAlreadyDiscovered(candidate: PlayObject, additional: PlayObject[] = []) {
        for (const play of [...additional, ...this.getFlatRecentlyDiscoveredPlays()]) {
            if (this.isHistoryDuplicate(play, candidate)) {
                return play;
            }
        }
        return undefined;
    }

    protected diffHistoryEntries(entries: RoonHistoryEntry[]) {
        if (entries.length === 0) {
            this.historyReference = [];
            return [];
        }

        const currentIds = entries.map((x) => x.entryId);
        if (this.historyReference.length === 0) {
            this.historyReference = currentIds;
            return [];
        }

        const firstKnownIndex = currentIds.indexOf(this.historyReference[0]);
        if (firstKnownIndex === -1) {
            this.logger.warn('Roon history order changed unexpectedly; resetting history reference without scrobbling new entries');
            this.historyReference = currentIds;
            return [];
        }

        const overlap = Math.min(this.historyReference.length, currentIds.length - firstKnownIndex);
        const consistent = this.historyReference
            .slice(0, overlap)
            .every((id, index) => currentIds[firstKnownIndex + index] === id);

        if (!consistent) {
            this.logger.warn('Roon history order became inconsistent; resetting history reference without scrobbling new entries');
            this.historyReference = currentIds;
            return [];
        }

        this.historyReference = currentIds;
        return entries.slice(0, firstKnownIndex);
    }

    protected async getHistoryEntries(limit: number = defaultHistoryFetchCount) {
        if (!this.historyScrobbling) {
            return [];
        }
        if (this.roon === undefined) {
            return [];
        }

        const items = await this.roon.getHistoryItems(this.historyBrowsePath, limit);
        this.logHistoryPayload(items);
        const entries = items
            .map((item) => this.historyItemToEntry(item))
            .filter((entry): entry is RoonHistoryEntry => entry !== undefined);
        this.logger.debug(`Roon history browse returned ${items.length} items, ${entries.filter((x) => x.play !== undefined).length} parseable plays`);
        return entries;
    }

    protected async fetchHistoryCandidates(limit: number = defaultHistoryFetchCount, hydrateReference = false) {
        try {
            if ((this.config.options?.logPayload || isDebugMode()) && !this.browseTreeLogged) {
                this.browseTreeLogged = true;
                await this.roon?.logBrowseTree(2, 25);
            }
            const entries = await this.getHistoryEntries(limit);
            this.markHistoryAvailable();
            if (hydrateReference) {
                this.historyReference = entries.map((x) => x.entryId);
                const hydrated = entries.map((x) => x.play).filter((x): x is PlayObject => x !== undefined);
                this.logger.debug(`Hydrated Roon history reference with ${entries.length} entries and ${hydrated.length} parseable plays`);
                return hydrated;
            }

            const newEntries = this.diffHistoryEntries(entries);
            const plays = newEntries.map((x) => x.play).filter((x): x is PlayObject => x !== undefined);
            this.logger.debug(`Roon history diff => fetched ${entries.length} entries, ${newEntries.length} new entries, ${plays.length} parseable new plays`);
            return plays;
        } catch (e) {
            this.markHistoryFailure(`Roon history browsing is unavailable; continuing with transport-only polling`, e);
            return [];
        }
    }

    getUpstreamRecentlyPlayed = async (options: RecentlyPlayedOptions = {}): Promise<PlayObject[]> => {
        const {limit = defaultHistoryFetchCount} = options;
        return await this.fetchHistoryCandidates(limit, true);
    }

    static formatPlayObj(zone: RoonZone, options: FormatPlayObjectOptions = {}): PlayObject {
        const nowPlaying = zone.now_playing ?? {};
        const track = getFirstNonEmptyString([
            nowPlaying.three_line?.line1,
            nowPlaying.two_line?.line1,
            nowPlaying.one_line?.line1,
        ]);
        const artistLine = getFirstNonEmptyString([
            nowPlaying.three_line?.line2,
            nowPlaying.two_line?.line2,
        ]);
        const album = getFirstNonEmptyString([
            nowPlaying.three_line?.line3,
        ]);
        const artistCredits = artistLine !== undefined ? parseArtistCredits(artistLine, true, false) : undefined;
        const artists = [artistCredits?.primary, ...(artistCredits?.secondary ?? [])].filter((x): x is string => x !== undefined);
        const position = zone.now_playing?.seek_position ?? zone.seek_position ?? 0;
        const trackId = (() => {
            for (const value of [nowPlaying.item_key, nowPlaying.queue_item_id]) {
                if (value === undefined || value === null) {
                    continue;
                }
                const normalized = `${value}`.trim();
                if (normalized !== '') {
                    return normalized;
                }
            }
            return undefined;
        })();

        const play: PlayObjectLifecycleless = {
            data: {
                artists,
                album,
                track,
                duration: nowPlaying.length,
                playDate: dayjs().subtract(position, 'second'),
            },
            meta: {
                source: 'Roon',
                parsedFrom: 'zone',
                mediaType: 'track',
                trackId,
                deviceId: zone.zone_id,
                trackProgressPosition: position,
            }
        }

        return baseFormatPlayObj(zone, play);
    }

    zoneToPlayerState(zone: RoonZone): PlayerStateDataMaybePlay | undefined {
        const status = ZONE_TO_PLAYER_STATE[zone.state ?? ''] ?? REPORTED_PLAYER_STATUSES.unknown;
        const platformId: [string, string] = [zone.zone_id, NO_USER];

        if (status === REPORTED_PLAYER_STATUSES.stopped) {
            if (!this.hasPlayer({platformId})) {
                return undefined;
            }
            return {
                platformId,
                status,
            };
        }

        const valid = this.isZoneValid(zone);
        if (valid !== true) {
            this.filterFailed(`Dropping Roon zone '${this.getZoneName(zone)}' because ${valid}`);
            return undefined;
        }

        const play = RoonApiSource.formatPlayObj(zone);
        return {
            platformId,
            status,
            position: play.meta.trackProgressPosition,
            play,
        };
    }

    protected getBackloggedPlays = async (options: RecentlyPlayedOptions = {}): Promise<PlayObject[]> => {
        const {limit = this.SCROBBLE_BACKLOG_COUNT || defaultHistoryFetchCount} = options;
        return await this.fetchHistoryCandidates(limit, true);
    }

    getRecentlyPlayed = async (options: RecentlyPlayedOptions = {}) => {
        const zones = this.roon?.getZones() ?? [];
        zones.forEach((zone) => this.logZonePayload(zone));
        const playerStates = zones
            .map(x => this.zoneToPlayerState(x))
            .filter((x): x is PlayerStateDataMaybePlay => x !== undefined);

        const zonePlays = await this.processRecentPlays(playerStates);
        if (!this.shouldPollHistory()) {
            return zonePlays;
        }

        this.lastHistoryCheckAt = dayjs();
        const {limit = defaultHistoryFetchCount} = options;
        const historyCandidates = await this.fetchHistoryCandidates(limit, false);
        let suppressedHistory = 0;
        const dedupedHistory = historyCandidates.filter((play) => {
            const duplicate = this.historyAlreadyDiscovered(play, zonePlays);
            if (duplicate !== undefined) {
                suppressedHistory++;
                this.logger.debug(`Suppressing Roon history duplicate => ${play.data.track ?? play.meta.trackId ?? play.meta.playId} matched ${duplicate.meta.parsedFrom ?? duplicate.meta.source ?? 'existing play'}`);
                return false;
            }
            return true;
        });
        this.logger.debug(`Roon poll summary => ${zonePlays.length} zone plays, ${historyCandidates.length} history candidates, ${suppressedHistory} history duplicates suppressed, ${dedupedHistory.length} history plays emitted`);

        return [...zonePlays, ...dedupedHistory];
    }

    public additionalApiData(): Record<string, any> {
        const core = this.roon?.getPairedCore();
        if (core === undefined) {
            return {};
        }
        return {
            roonCore: core.display_name ?? core.core_id
        };
    }

    public async destroy() {
        this.roon?.stop?.();
        await super.destroy();
    }
}
