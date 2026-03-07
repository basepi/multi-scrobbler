import { PollingOptions } from "../common.js";
import { CommonSourceConfig, CommonSourceData } from "./index.js";

export interface RoonSourceData extends CommonSourceData, PollingOptions {
    /**
     * Hostname or IP address of the Roon Core.
     *
     * If omitted, Multi-Scrobbler will use discovery.
     *
     * @examples ["192.168.0.20", "roon.local"]
     * */
    host?: string

    /**
     * Websocket port of the Roon Core.
     *
     * Must be provided together with `host`.
     *
     * @examples [9100]
     * */
    port?: number

    /**
     * Friendly display name shown in Roon's Extensions settings.
     *
     * @default "Multi-Scrobbler"
     * @examples ["Multi-Scrobbler"]
     * */
    displayName?: string

    /**
     * Only scrobble zones whose display names contain strings from this list (case-insensitive).
     * */
    zoneNamesAllow?: string | string[]

    /**
     * Do not scrobble zones whose display names contain strings from this list (case-insensitive).
     * */
    zoneNamesBlock?: string | string[]

    /**
     * Poll Roon browse history for completed listens, including ARC activity that does not appear as a transport zone.
     *
     * @default true
     * */
    historyScrobbling?: boolean

    /**
     * Minimum number of seconds between history refreshes.
     *
     * @default 30
     * */
    historyCheckInterval?: number

    /**
     * Advanced override for the browse node titles used to navigate to Roon History.
     *
     * @default ["My Stuff", "History"]
     * */
    historyBrowsePath?: string[]
}

export interface RoonSourceConfig extends CommonSourceConfig {
    data: RoonSourceData
}

export interface RoonSourceAIOConfig extends RoonSourceConfig {
    type: 'roon'
}
