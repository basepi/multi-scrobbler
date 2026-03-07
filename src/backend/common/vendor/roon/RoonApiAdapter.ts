import { Logger } from "@foxxmd/logging";
import EventEmitter from "events";
import { createRequire } from "module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
    RoonBrowseItem,
    RoonBrowseList,
    RoonBrowseLoadOptions,
    RoonBrowseLoadResult,
    RoonBrowseOptions,
    RoonBrowseResult,
    RoonCore,
    RoonPersistedState,
    RoonZone,
} from "./interfaces.js";

const require = createRequire(import.meta.url);
const RoonApi = require('node-roon-api');
const RoonApiBrowse = require('node-roon-api-browse');
const RoonApiTransport = require('node-roon-api-transport');

interface ResolvedBrowseState {
    pathTitles: string[]
    hierarchy: string
    multiSessionKey: string
    level: number
}

interface RoonApiAdapterOptions {
    configDir: string
    statePath: string
    displayName: string
    version: string
    logger: Logger
    host?: string
    port?: number
}

export class RoonApiAdapter extends EventEmitter {
    protected logger: Logger;
    protected statePath: string;
    protected displayName: string;
    protected version: string;
    protected host?: string;
    protected port?: number;

    protected roon: any;
    protected directConnection: any;
    protected reconnectTimeout?: NodeJS.Timeout;
    protected discoveryStarted = false;
    protected stopping = false;
    protected pairedCore?: RoonCore;
    protected zones: Map<string, RoonZone> = new Map();
    protected historyBrowseState?: ResolvedBrowseState;

    constructor(options: RoonApiAdapterOptions) {
        super();
        this.logger = options.logger;
        this.statePath = options.statePath;
        this.displayName = options.displayName;
        this.version = options.version;
        this.host = options.host;
        this.port = options.port;
    }

    public getPersistedState(): RoonPersistedState {
        try {
            const content = readFileSync(this.statePath, {encoding: 'utf8'});
            return JSON.parse(content) as RoonPersistedState;
        } catch (e) {
            return {};
        }
    }

    public setPersistedState(state: RoonPersistedState) {
        mkdirSync(path.dirname(this.statePath), {recursive: true});
        writeFileSync(this.statePath, JSON.stringify(state, null, 2), {encoding: 'utf8'});
    }

    protected clearPairedCore(core?: RoonCore) {
        if (core === undefined) {
            return;
        }

        this.pairedCore = undefined;
        this.zones.clear();
        this.historyBrowseState = undefined;
        this.emit('zonesUpdated', this.getZones());
        this.emit('unpaired', core);
    }

    protected createApi() {
        if (this.roon !== undefined) {
            return this.roon;
        }

        this.roon = new RoonApi({
            extension_id: 'io.github.foxxmd.multiscrobbler.roon',
            display_name: this.displayName,
            display_version: this.version,
            publisher: 'FoxxMD',
            email: 'foxxmd@users.noreply.github.com',
            website: 'https://github.com/FoxxMD/multi-scrobbler',
            core_paired: (core: RoonCore) => this.onCorePaired(core),
            core_unpaired: (core: RoonCore) => this.onCoreUnpaired(core),
            get_persisted_state: () => this.getPersistedState(),
            set_persisted_state: (state: RoonPersistedState) => this.setPersistedState(state),
        });

        this.roon.init_services({
            required_services: [RoonApiTransport, RoonApiBrowse]
        });

        return this.roon;
    }

    protected connectDirect() {
        if (this.host === undefined || this.port === undefined || this.directConnection !== undefined) {
            return;
        }

        const roon = this.createApi();
        this.logger.debug(`Connecting directly to Roon Core at ${this.host}:${this.port}`);
        const connection = roon.ws_connect({
            host: this.host,
            port: this.port,
            onclose: () => {
                const previousCore = this.pairedCore;
                this.directConnection = undefined;
                this.logger.warn(`Disconnected from Roon Core websocket at ${this.host}:${this.port}`);
                this.clearPairedCore(previousCore);
                if (!this.stopping) {
                    this.scheduleReconnect();
                }
            },
            onerror: () => {
                this.logger.warn(`Encountered websocket error while connecting to Roon Core at ${this.host}:${this.port}`);
                this.emit('error', new Error(`Encountered error while connecting to Roon Core at ${this.host}:${this.port}`));
            }
        });
        const originalOnOpen = connection.transport.onopen;
        connection.transport.onopen = () => {
            this.logger.info(`Connected to Roon Core websocket at ${this.host}:${this.port}; registering '${this.displayName}'`);
            originalOnOpen?.();
        };
        this.directConnection = connection;
    }

    protected scheduleReconnect() {
        if (this.host === undefined || this.port === undefined || this.reconnectTimeout !== undefined) {
            return;
        }

        this.logger.info(`Scheduling reconnect to Roon Core at ${this.host}:${this.port} in 5 seconds`);
        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = undefined;
            if (!this.stopping && this.pairedCore === undefined) {
                this.connectDirect();
            }
        }, 5000);
    }

    protected hydrateZones(core: RoonCore) {
        const transport = core.services.RoonApiTransport;
        const zones = Object.values(transport?._zones ?? {});
        this.zones = new Map(zones.map(x => [x.zone_id, x]));
        this.emit('zonesUpdated', this.getZones());
    }

    protected onCorePaired(core: RoonCore) {
        if (this.pairedCore !== undefined && this.pairedCore.core_id !== core.core_id) {
            this.clearPairedCore(this.pairedCore);
        }
        this.pairedCore = core;
        this.historyBrowseState = undefined;

        const transport = core.services.RoonApiTransport;
        if (transport === undefined) {
            this.emit('error', new Error('Roon transport service was not available after pairing'));
            return;
        }

        transport.subscribe_zones(() => {
            this.hydrateZones(core);
        });
        this.hydrateZones(core);
        this.emit('paired', core);
    }

    protected onCoreUnpaired(core: RoonCore) {
        if (this.pairedCore?.core_id !== core.core_id) {
            return;
        }
        this.clearPairedCore(core);
    }

    public start() {
        this.stopping = false;
        this.createApi();

        if (this.host !== undefined && this.port !== undefined) {
            this.logger.info(`Starting Roon adapter in direct-connect mode for ${this.host}:${this.port}`);
            this.connectDirect();
            return;
        }

        if (!this.discoveryStarted) {
            this.discoveryStarted = true;
            this.logger.info('Starting Roon discovery');
            this.roon.start_discovery();
        }
    }

    public waitForPair(timeoutMs: number = 5000): Promise<boolean> {
        if (this.isPaired()) {
            return Promise.resolve(true);
        }

        return new Promise((resolve) => {
            const onPaired = () => {
                cleanup();
                resolve(true);
            };
            const timeout = setTimeout(() => {
                cleanup();
                resolve(this.isPaired());
            }, timeoutMs);

            const cleanup = () => {
                clearTimeout(timeout);
                this.off('paired', onPaired);
            };

            this.on('paired', onPaired);
        });
    }

    public stop() {
        this.stopping = true;
        if (this.reconnectTimeout !== undefined) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = undefined;
        }
        if (this.discoveryStarted) {
            this.roon?.stop_discovery?.();
            this.discoveryStarted = false;
        }
        if (this.directConnection !== undefined) {
            this.directConnection.transport?.close?.();
            this.directConnection = undefined;
        }
        this.roon?.disconnect_all?.();
        this.pairedCore = undefined;
        this.zones.clear();
    }

    public isPaired() {
        return this.pairedCore !== undefined;
    }

    public getPairedCore() {
        return this.pairedCore;
    }

    public getZones() {
        return Array.from(this.zones.values());
    }

    protected getBrowseService(core: RoonCore = this.pairedCore as RoonCore) {
        const browse = core?.services?.RoonApiBrowse;
        if (browse === undefined) {
            throw new Error('Roon browse service was not available after pairing');
        }
        return browse;
    }

    protected browse(core: RoonCore, opts: RoonBrowseOptions): Promise<RoonBrowseResult> {
        return new Promise((resolve, reject) => {
            this.getBrowseService(core).browse(opts, (error, body) => {
                if (error !== false) {
                    reject(new Error(`Roon browse request failed: ${error}`));
                    return;
                }
                resolve(body);
            });
        });
    }

    protected load(core: RoonCore, opts: RoonBrowseLoadOptions): Promise<RoonBrowseLoadResult> {
        return new Promise((resolve, reject) => {
            this.getBrowseService(core).load(opts, (error, body) => {
                if (error !== false) {
                    reject(new Error(`Roon browse load failed: ${error}`));
                    return;
                }
                resolve(body);
            });
        });
    }

    protected normalizeBrowseTitle(value?: string) {
        return value?.trim().toLocaleLowerCase() ?? '';
    }

    protected async browseToPath(core: RoonCore, pathTitles: string[], multiSessionKey: string, hierarchy: string): Promise<ResolvedBrowseState> {
        let result = await this.browse(core, {hierarchy, multi_session_key: multiSessionKey, pop_all: true});
        let list = result.list;
        this.logger.debug(`Resolving Roon browse path ${pathTitles.join(' > ')} from root '${list?.title ?? hierarchy}'`);

        for (const title of pathTitles) {
            const level = list?.level ?? 0;
            const loadResult = await this.load(core, {
                hierarchy,
                multi_session_key: multiSessionKey,
                level,
                offset: 0,
                count: Math.max(100, list?.count ?? 100),
            });
            const availableTitles = (loadResult.items ?? []).map((item) => item.title ?? '<untitled>');
            this.logger.debug(`Roon browse level ${level} options => ${availableTitles.join(' | ')}`);
            const normalizedTarget = this.normalizeBrowseTitle(title);
            const selected = (loadResult.items ?? []).find((item) => this.normalizeBrowseTitle(item.title) === normalizedTarget)
                ?? (loadResult.items ?? []).find((item) => this.normalizeBrowseTitle(item.title).includes(normalizedTarget));

            if (selected?.item_key === undefined) {
                throw new Error(`Could not find Roon browse item '${title}' while resolving history path`);
            }
            this.logger.debug(`Selected Roon browse item '${selected.title ?? title}' for target '${title}'`);

            result = await this.browse(core, {
                hierarchy,
                multi_session_key: multiSessionKey,
                item_key: selected.item_key,
            });
            list = result.list;
        }

        this.logger.debug(`Resolved Roon browse path ${pathTitles.join(' > ')} to level ${list?.level ?? 0} titled '${list?.title ?? 'unknown'}'`);

        return {
            pathTitles: [...pathTitles],
            hierarchy,
            multiSessionKey,
            level: list?.level ?? 0,
        };
    }

    public async getHistoryItems(pathTitles: string[], count: number = 100): Promise<RoonBrowseItem[]> {
        if (!this.isPaired()) {
            return [];
        }

        const core = this.getPairedCore();
        if (core === undefined) {
            return [];
        }

        const hierarchy = 'browse';
        const multiSessionKey = 'multi-scrobbler-history';
        const pathKey = pathTitles.map((x) => this.normalizeBrowseTitle(x)).join('>');

        const loadHistoryItems = async () => {
            if (this.historyBrowseState === undefined
                || this.historyBrowseState.hierarchy !== hierarchy
                || this.historyBrowseState.multiSessionKey !== multiSessionKey
                || this.historyBrowseState.pathTitles.map((x) => this.normalizeBrowseTitle(x)).join('>') !== pathKey) {
                this.historyBrowseState = await this.browseToPath(core, pathTitles, multiSessionKey, hierarchy);
            }

            const {items = []} = await this.load(core, {
                hierarchy,
                multi_session_key: multiSessionKey,
                level: this.historyBrowseState.level,
                offset: 0,
                count,
            });
            return items;
        };

        try {
            return await loadHistoryItems();
        } catch (e) {
            this.historyBrowseState = undefined;
            return await loadHistoryItems();
        }
    }

    public async logBrowseTree(maxDepth: number = 2, maxItemsPerLevel: number = 50) {
        if (!this.isPaired()) {
            return;
        }

        const core = this.getPairedCore();
        if (core === undefined) {
            return;
        }

        const hierarchy = 'browse';
        const multiSessionKey = `multi-scrobbler-tree-${Date.now()}`;

        const walk = async (path: string[], itemKey: string | undefined, depth: number) => {
            const browseResult = await this.browse(core, itemKey === undefined ? {
                hierarchy,
                multi_session_key: multiSessionKey,
                pop_all: path.length === 0,
            } : {
                hierarchy,
                multi_session_key: multiSessionKey,
                item_key: itemKey,
            });

            const level = browseResult.list?.level ?? 0;
            const title = browseResult.list?.title ?? (path[path.length - 1] ?? 'root');
            const prefix = path.length === 0 ? 'Roon browse tree root' : `Roon browse tree ${path.join(' > ')}`;
            this.logger.debug(`${prefix} => level ${level} '${title}'`);

            if (depth >= maxDepth) {
                return;
            }

            const loadResult = await this.load(core, {
                hierarchy,
                multi_session_key: multiSessionKey,
                level,
                offset: 0,
                count: maxItemsPerLevel,
            });

            for (const item of loadResult.items ?? []) {
                const itemTitle = item.title ?? '<untitled>';
                const itemPath = [...path, itemTitle];
                this.logger.debug(`Roon browse tree item => ${itemPath.join(' > ')} [hint=${item.hint ?? 'none'}]`);
                if (item.hint === 'list' && item.item_key !== undefined) {
                    await walk(itemPath, item.item_key, depth + 1);
                }
            }
        };

        try {
            await walk([], undefined, 0);
        } catch (e) {
            this.logger.warn(`Failed while enumerating Roon browse tree`);
            this.logger.debug(e);
        }
    }
}
