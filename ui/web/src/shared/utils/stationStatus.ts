/**
 * @file stationStatus.ts
 * @description Pure utility functions for OCPP connector/station status mapping.
 * These are not Vue composables (no reactive state) — they are pure utility functions
 * consumed exclusively by skin components via the shared layer.
 */
import {
  type ChargingStationData,
  type ConnectorEntry,
  type Status,
  WebSocketReadyState,
} from 'ui-common'

/**
 * Status variant type for UI display.
 * Maps semantic OCPP states to visual indicator categories.
 */
export type StatusVariant = 'err' | 'idle' | 'ok' | 'warn'

/**
 * Gets the ATG status for a specific connector from the station's ATG statuses array.
 * @param station - The charging station data
 * @param connectorId - The connector identifier
 * @returns The ATG status, or undefined if not found
 */
export function getATGStatus (
  station: ChargingStationData,
  connectorId: number
): Status | undefined {
  return station.automaticTransactionGenerator?.automaticTransactionGeneratorStatuses?.find(
    entry => entry.connectorId === connectorId
  )?.status
}

/**
 * Extracts a flat array of connector entries from a charging station, filtering out placeholder
 * connectors (connectorId === 0) and placeholder EVSEs (evseId === 0).
 * @param station - The charging station data
 * @returns Flat array of connector entries with optional evseId
 */
export function getConnectorEntries (station: ChargingStationData): ConnectorEntry[] {
  const evses = station.evses
  if (Array.isArray(evses) && evses.length > 0) {
    return getEntriesFromEvses(evses)
  }
  return (station.connectors ?? [])
    .filter(c => c.connectorId > 0)
    .map(c => ({
      connectorId: c.connectorId,
      connectorStatus: c.connectorStatus,
    }))
}

/**
 * Builds a flat array of connector entries from the station's EVSE list, skipping placeholder
 * EVSEs (evseId === 0) and placeholder connectors (connectorId === 0).
 * @param evses - The station's EVSE list (non-empty)
 * @returns Flat array of connector entries with evseId
 */
function getEntriesFromEvses (
  evses: NonNullable<ChargingStationData['evses']>
): ConnectorEntry[] {
  const entries: ConnectorEntry[] = []
  for (const evse of evses) {
    if (evse.evseId <= 0) continue
    for (const c of evse.evseStatus.connectors) {
      if (c.connectorId <= 0) continue
      entries.push({
        connectorId: c.connectorId,
        connectorStatus: c.connectorStatus,
        evseId: evse.evseId,
      })
    }
  }
  return entries
}

// cspell:ignore suspendedev suspendedevse
const CONNECTOR_STATUS_VARIANT: Readonly<Record<string, StatusVariant>> = Object.freeze({
  available: 'ok',
  charging: 'warn',
  faulted: 'err',
  finishing: 'warn',
  occupied: 'warn',
  preparing: 'warn',
  suspendedev: 'warn',
  suspendedevse: 'warn',
  unavailable: 'err',
})

/**
 * Maps an OCPP connector status string to a display variant.
 * @param status - The OCPP connector status value
 * @returns The display variant for the status
 */
export function getConnectorStatusVariant (status?: string): StatusVariant {
  if (status == null) return 'idle'
  return CONNECTOR_STATUS_VARIANT[status.toLowerCase()] ?? 'idle'
}

/**
 * Maps a WebSocket ready state to a display variant.
 * @param wsState - The WebSocket readyState value
 * @returns The display variant for the WebSocket state
 */
export function getWebSocketStateVariant (wsState?: number): StatusVariant {
  switch (wsState) {
    case WebSocketReadyState.CLOSED:
      return 'err'
    case WebSocketReadyState.CLOSING:
      return 'warn'
    case WebSocketReadyState.CONNECTING:
      return 'warn'
    case WebSocketReadyState.OPEN:
      return 'ok'
    default:
      return 'idle'
  }
}
