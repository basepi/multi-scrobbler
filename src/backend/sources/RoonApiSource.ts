import dayjs from "dayjs";
import EventEmitter from "events";
import { PlayObject, PlayObjectLifecycleless } from "../../core/Atomic.js";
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
import { RoonNowPlaying, RoonZone } from "../common/vendor/roon/interfaces.js";
import { baseFormatPlayObj } from "../utils/PlayTransformUtils.js";
import { isPortReachable } from "../utils/NetworkUtils.js";
import { hashObject } from "../utils/StringUtils.js";
import { getFirstNonEmptyString, isDebugMode } from "../utils.js";
import { parseArtistCredits, parseArrayFromMaybeString } from "../utils/StringUtils.js";
import { MemoryPositionalSource } from "./MemoryPositionalSource.js";

const ZONE_TO_PLAYER_STATE: Record<string, ReportedPlayerStatus> = {
    playing: REPORTED_PLAYER_STATUSES.playing,
    paused: REPORTED_PLAYER_STATUSES.paused,
    loading: REPORTED_PLAYER_STATUSES.playing,
    stopped: REPORTED_PLAYER_STATUSES.stopped,
}

const waitToPairMs = 5000;

export default class RoonApiSource extends MemoryPositionalSource {
    declare config: RoonSourceConfig;

    roon?: RoonApiAdapter;
    workingCredsPath: string;
    appVersion: string;
    zoneNamesAllow: string[] = [];
    zoneNamesBlock: string[] = [];
    logFilterFailure: false | 'debug' | 'warn';
    loggedZonePayloads: Set<string> = new Set();

    constructor(name: string, config: RoonSourceConfig, internal: InternalConfig, emitter: EventEmitter) {
        const {
            data: {
                interval = 5,
                ...rest
            } = {}
        } = config;
        super('roon', name, {...config, data: {...rest, interval}}, internal, emitter);
        this.canPoll = true;
        this.requiresAuth = true;
        this.requiresAuthInteraction = true;
        this.multiPlatform = true;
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
            this.logger.info(`Paired with Roon Core ${core.display_name ?? core.core_id}`);
            if (!this.polling && !this.initializing) {
                this.poll({force: false, notify: false}).catch((e) => this.logger.error(e));
            }
        });

        this.roon.on('unpaired', (core) => {
            this.authed = false;
            this.authFailure = false;
            this.connectionOK = false;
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
        if (logFilterFailure !== false && !['debug', 'warn'].includes(logFilterFailure)) {
            this.logger.warn(`logFilterFailure value of '${logFilterFailure.toString()}' is not valid. Logging will be disabled for filter failures until the config is corrected.`);
            this.logFilterFailure = false;
        } else {
            this.logFilterFailure = logFilterFailure;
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

    getRecentlyPlayed = async () => {
        const zones = this.roon?.getZones() ?? [];
        zones.forEach((zone) => this.logZonePayload(zone));
        const playerStates = zones
            .map(x => this.zoneToPlayerState(x))
            .filter((x): x is PlayerStateDataMaybePlay => x !== undefined);

        return await this.processRecentPlays(playerStates);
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
        this.roon?.stop();
        await super.destroy();
    }
}
