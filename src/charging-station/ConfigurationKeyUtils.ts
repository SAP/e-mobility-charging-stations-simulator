import type { ChargingStation } from './ChargingStation.js'

import {
  type ChargingStationInfo,
  type ConfigurationKey,
  type ConfigurationKeyType,
  OCPP20ComponentName,
  StandardParametersKey,
  VendorParametersKey,
} from '../types/index.js'
import { isNotEmptyString, isOCPP20x, logger, SupervisionUrlSchema } from '../utils/index.js'

export const buildConfigKey = (component: string, variable: string, instance?: string): string => {
  const base = `${component}.${variable}`
  return instance != null ? `${base}.${instance}` : base
}

const OCPP2_PARAMETER_KEY_MAP = new Map<ConfigurationKeyType, ConfigurationKeyType>([
  [
    StandardParametersKey.AuthorizeRemoteTxRequests,
    buildConfigKey(OCPP20ComponentName.AuthCtrlr, StandardParametersKey.AuthorizeRemoteStart),
  ],
  [
    StandardParametersKey.ClockAlignedDataInterval,
    buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, StandardParametersKey.AlignedDataInterval),
  ],
  [
    StandardParametersKey.ConnectionTimeOut,
    buildConfigKey(OCPP20ComponentName.TxCtrlr, StandardParametersKey.EVConnectionTimeOut),
  ],
  [
    StandardParametersKey.HeartbeatInterval,
    buildConfigKey(OCPP20ComponentName.OCPPCommCtrlr, StandardParametersKey.HeartbeatInterval),
  ],
  [
    StandardParametersKey.HeartBeatInterval,
    buildConfigKey(OCPP20ComponentName.OCPPCommCtrlr, StandardParametersKey.HeartbeatInterval),
  ],
  [
    StandardParametersKey.LocalAuthListEnabled,
    buildConfigKey(OCPP20ComponentName.LocalAuthListCtrlr, StandardParametersKey.Enabled),
  ],
  [
    StandardParametersKey.LocalAuthorizeOffline,
    buildConfigKey(OCPP20ComponentName.AuthCtrlr, StandardParametersKey.LocalAuthorizationOffline),
  ],
  [
    StandardParametersKey.LocalPreAuthorize,
    buildConfigKey(OCPP20ComponentName.AuthCtrlr, StandardParametersKey.LocalPreAuthorization),
  ],
  [
    StandardParametersKey.MeterValuesAlignedData,
    buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, StandardParametersKey.Measurands),
  ],
  [
    StandardParametersKey.MeterValueSampleInterval,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, StandardParametersKey.TxUpdatedInterval),
  ],
  [
    StandardParametersKey.MeterValuesSampledData,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, StandardParametersKey.TxUpdatedMeasurands),
  ],
  [
    StandardParametersKey.ReserveConnectorZeroSupported,
    buildConfigKey(OCPP20ComponentName.ReservationCtrlr, StandardParametersKey.NonEvseSpecific),
  ],
  [
    StandardParametersKey.StopTxnAlignedData,
    buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, StandardParametersKey.TxEndedMeasurands),
  ],
  [
    StandardParametersKey.StopTxnSampledData,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, StandardParametersKey.TxEndedMeasurands),
  ],
  [
    StandardParametersKey.WebSocketPingInterval,
    buildConfigKey(OCPP20ComponentName.OCPPCommCtrlr, StandardParametersKey.WebSocketPingInterval),
  ],
  [
    VendorParametersKey.AlignedDataSignReadings,
    buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, StandardParametersKey.SignReadings),
  ],
  [
    VendorParametersKey.AlignedDataSignUpdatedReadings,
    buildConfigKey(OCPP20ComponentName.AlignedDataCtrlr, VendorParametersKey.SignUpdatedReadings),
  ],
  [
    VendorParametersKey.MeterPublicKey,
    buildConfigKey(OCPP20ComponentName.FiscalMetering, VendorParametersKey.PublicKey),
  ],
  [
    VendorParametersKey.PublicKeyWithSignedMeterValue,
    buildConfigKey(
      OCPP20ComponentName.OCPPCommCtrlr,
      StandardParametersKey.PublicKeyWithSignedMeterValue
    ),
  ],
  [
    VendorParametersKey.SampledDataSignReadings,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, StandardParametersKey.SignReadings),
  ],
  [
    VendorParametersKey.SampledDataSignStartedReadings,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, VendorParametersKey.SignStartedReadings),
  ],
  [
    VendorParametersKey.SampledDataSignUpdatedReadings,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, VendorParametersKey.SignUpdatedReadings),
  ],
  [
    VendorParametersKey.SigningMethod,
    buildConfigKey(OCPP20ComponentName.FiscalMetering, VendorParametersKey.SigningMethod),
  ],
  [
    VendorParametersKey.StartTxnSampledData,
    buildConfigKey(OCPP20ComponentName.SampledDataCtrlr, StandardParametersKey.TxStartedMeasurands),
  ],
])

// OCPP 2.0.x stations store the mapped 1.6 keys under their 2.0.1
// namespaced variable name; other versions use the key as-is.
export const resolveOcppParameterKey = (
  ocppVersion: string | undefined,
  key: ConfigurationKeyType
): ConfigurationKeyType =>
  isOCPP20x(ocppVersion) ? (OCPP2_PARAMETER_KEY_MAP.get(key) ?? key) : key

const resolveKey = (
  chargingStation: ChargingStation,
  key: ConfigurationKeyType
): ConfigurationKeyType => resolveOcppParameterKey(chargingStation.stationInfo?.ocppVersion, key)

/**
 * Whether the station's supervision OCPP key is active: the configuration
 * flag is on and the key is non-empty. Empty keys are never dialed — the
 * consumer falls back to the configured supervision URL — so writers treat
 * them as inactive instead of guarding a value the station never reads.
 * @param chargingStation - Station whose stationInfo holds the flag and key.
 * @returns `true` when the supervision OCPP key is active.
 */
export const isSupervisionOcppKeyActive = (
  chargingStation: ChargingStation
): chargingStation is ChargingStation & {
  stationInfo: ChargingStationInfo & { supervisionUrlOcppKey: string }
} =>
  chargingStation.stationInfo?.supervisionUrlOcppConfiguration === true &&
  isNotEmptyString(chargingStation.stationInfo.supervisionUrlOcppKey)

/**
 * Whether a raw OCPP configuration value is acceptable as the supervision
 * URL held by the active supervision OCPP key. The endpoint policy (schemes, fragment and query
 * delimiters, `ws+unix:` socket and request path) is the shared
 * `SupervisionUrlSchema`. The OCPP key stores the value as sent, so the raw
 * value is checked for whitespace and control characters before schema
 * parsing: `z.url()` strips surrounding whitespace from its output, which
 * would hide padded values from the policy. The check is deliberately
 * stricter than the dial path (which trims the base before appending the
 * station identity): it enforces the same input hygiene as the runtime write
 * guards and keeps the stored OCPP value clean.
 * @param value - Candidate supervision URL.
 * @returns `true` when the raw value has no whitespace or control characters
 * and satisfies `SupervisionUrlSchema`.
 */
export const isSupportedSupervisionUrl = (value: string): boolean =>
  // eslint-disable-next-line no-control-regex -- control characters are rejected on purpose
  !/[\s\u0000-\u0008\u000E-\u001F\u007F]/.test(value) &&
  SupervisionUrlSchema.safeParse(value).success

export const warnOnOCPP16TemplateKeys = (chargingStation: ChargingStation): void => {
  const version = chargingStation.stationInfo?.ocppVersion
  if (!isOCPP20x(version)) {
    return
  }
  const keys = chargingStation.ocppConfiguration?.configurationKey
  if (!Array.isArray(keys)) {
    return
  }
  for (const entry of keys) {
    const resolved = OCPP2_PARAMETER_KEY_MAP.get(entry.key)
    if (resolved != null) {
      logger.warn(
        `${chargingStation.logPrefix()} Template uses OCPP 1.6 key '${entry.key}', use OCPP 2.0.1 variable '${resolved}' instead`
      )
    }
  }
}

interface AddConfigurationKeyParams {
  caseInsensitive?: boolean
  overwrite?: boolean
  save?: boolean
}
interface ConfigurationKeyOptions {
  readonly?: boolean
  reboot?: boolean
  visible?: boolean
}
interface DeleteConfigurationKeyParams {
  caseInsensitive?: boolean
  save?: boolean
}

const matchesConfigurationKey = (
  configElement: ConfigurationKey,
  key: ConfigurationKeyType,
  caseInsensitive: boolean
): boolean =>
  caseInsensitive
    ? configElement.key.toLowerCase() === key.toLowerCase()
    : configElement.key === key

export const getConfigurationKey = (
  chargingStation: ChargingStation,
  key: ConfigurationKeyType,
  caseInsensitive = false
): ConfigurationKey | undefined => {
  if (!Array.isArray(chargingStation.ocppConfiguration?.configurationKey)) return undefined
  const resolvedKey = resolveKey(chargingStation, key)
  return chargingStation.ocppConfiguration.configurationKey.find(configElement =>
    matchesConfigurationKey(configElement, resolvedKey, caseInsensitive)
  )
}

const getConfigurationKeyIndex = (
  chargingStation: ChargingStation,
  key: ConfigurationKeyType,
  caseInsensitive = false
): number => {
  if (!Array.isArray(chargingStation.ocppConfiguration?.configurationKey)) {
    return -1
  }
  const resolvedKey = resolveKey(chargingStation, key)
  return chargingStation.ocppConfiguration.configurationKey.findIndex(configElement =>
    matchesConfigurationKey(configElement, resolvedKey, caseInsensitive)
  )
}

const applyConfigurationKeyOptions = (
  configurationKey: ConfigurationKey,
  options: ConfigurationKeyOptions
): void => {
  if (options.reboot != null && configurationKey.reboot !== options.reboot) {
    configurationKey.reboot = options.reboot
  }
  if (options.readonly != null && configurationKey.readonly !== options.readonly) {
    configurationKey.readonly = options.readonly
  }
  if (options.visible != null && configurationKey.visible !== options.visible) {
    configurationKey.visible = options.visible
  }
}

export const addConfigurationKey = (
  chargingStation: ChargingStation,
  key: ConfigurationKeyType,
  value: string,
  options?: ConfigurationKeyOptions,
  params?: AddConfigurationKeyParams
): void => {
  options = {
    readonly: false,
    reboot: false,
    visible: true,
    ...options,
  }
  params = { caseInsensitive: false, overwrite: false, save: false, ...params }
  if (!Array.isArray(chargingStation.ocppConfiguration?.configurationKey)) {
    return
  }
  const keyIndex = getConfigurationKeyIndex(chargingStation, key, params.caseInsensitive)
  if (keyIndex !== -1) {
    if (params.overwrite) {
      chargingStation.ocppConfiguration.configurationKey[keyIndex] = {
        ...chargingStation.ocppConfiguration.configurationKey[keyIndex],
        readonly: options.readonly ?? false,
        reboot: options.reboot,
        value,
        visible: options.visible,
      }
    } else {
      const configurationKey = chargingStation.ocppConfiguration.configurationKey[keyIndex]
      applyConfigurationKeyOptions(configurationKey, options)
      logger.error(
        `${chargingStation.logPrefix()} Trying to add an already existing configuration key: %j`,
        configurationKey
      )
      return
    }
  } else {
    chargingStation.ocppConfiguration.configurationKey.push({
      key: resolveKey(chargingStation, key),
      readonly: options.readonly ?? false,
      reboot: options.reboot,
      value,
      visible: options.visible,
    })
  }
  params.save && chargingStation.saveOcppConfiguration()
}

export const setConfigurationKeyValue = (
  chargingStation: ChargingStation,
  key: ConfigurationKeyType,
  value: string,
  caseInsensitive = false
): ConfigurationKey | undefined => {
  if (!Array.isArray(chargingStation.ocppConfiguration?.configurationKey)) {
    return undefined
  }
  const keyIndex = getConfigurationKeyIndex(chargingStation, key, caseInsensitive)
  if (keyIndex !== -1) {
    const keyFound = chargingStation.ocppConfiguration.configurationKey[keyIndex]
    keyFound.value = value
    chargingStation.saveOcppConfiguration()
    return keyFound
  }
  logger.error(
    `${chargingStation.logPrefix()} Trying to set a value on a non-existent configuration key: %j`,
    { key, value }
  )
  return undefined
}

export const deleteConfigurationKey = (
  chargingStation: ChargingStation,
  key: ConfigurationKeyType,
  params?: DeleteConfigurationKeyParams
): ConfigurationKey[] | undefined => {
  params = { caseInsensitive: false, save: true, ...params }
  if (!Array.isArray(chargingStation.ocppConfiguration?.configurationKey)) {
    return undefined
  }
  const keyIndex = getConfigurationKeyIndex(chargingStation, key, params.caseInsensitive)
  if (keyIndex !== -1) {
    const deletedConfigurationKey = chargingStation.ocppConfiguration.configurationKey.splice(
      keyIndex,
      1
    )
    params.save && chargingStation.saveOcppConfiguration()
    return deletedConfigurationKey
  }
  return undefined
}
