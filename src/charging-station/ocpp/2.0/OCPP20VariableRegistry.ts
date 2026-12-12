import { millisecondsToSeconds } from 'date-fns'

import type { ChargingStation } from '../../index.js'

import {
  AttributeEnumType,
  DataEnumType,
  MutabilityEnumType,
  OCPP20ChargingRateUnitEnumType,
  OCPP20ComponentName,
  OCPP20DeviceInfoVariableName,
  OCPP20IncomingRequestCommand,
  OCPP20MeasurandEnumType,
  OCPP20MessageFormatEnumType,
  OCPP20OperationalStatusEnumType,
  OCPP20OptionalVariableName,
  OCPP20RequestCommand,
  OCPP20RequiredVariableName,
  OCPP20UnitEnumType,
  OCPP20VendorVariableName,
  PersistenceEnumType,
  PublicKeyWithSignedMeterValueEnumType,
  ReasonCodeEnumType,
  SigningMethodEnumType,
  type VariableName,
} from '../../../types/index.js'
import {
  Constants,
  convertToFloat,
  convertToInt,
  convertToIntOrNaN,
  has,
  isEmpty,
} from '../../../utils/index.js'
import { OCPP20Constants } from './OCPP20Constants.js'

/**
 * Metadata describing a variable (component-level configuration or runtime state).
 *
 * Field notes:
 * - component: OCPP 2.0.1 Component name (registry key part)
 * - variable: Variable name (registry key part)
 * - instance: Optional instance qualifier (registry key part)
 * - mutability: ReadOnly | ReadWrite | WriteOnly (affects Get/SetVariables behavior)
 * - persistence: Persistent values survive restart; Volatile resolved dynamically or reset
 * - dataType: OCPP DataEnumType classification (string, integer, decimal, boolean, dateTime, list types)
 * - defaultValue: Used when no persistent value stored and no dynamicValueResolver provided
 * - dynamicValueResolver: Function returning a fresh value each resolution (overrides defaultValue)
 * - enumeration: Allowed discrete values for scalar types or list members (validated centrally)
 * - maxLength: Character length constraint applied before dataType-specific parsing
 * - min/max: Numeric bounds for integer/decimal
 * - positive: Enforces > 0 (combined with allowZero)
 * - allowZero: Permit zero when positive not set
 * - characteristics: Subset of OCPP characteristics currently modelled (maxLimit/minLimit/supportsMonitoring)
 * - supportedAttributes: Which OCPP attributes (Actual, Target, etc.) are supported
 * - supportsTarget: Allows Target attribute writes where applicable
 * - unit: Informational; not validated
 * - postProcess: Final transform applied on successful validation before persistence
 * - rebootRequired: Indicates changes require reboot (returned via SetVariablesResult)
 * - vendorSpecific: True when variable is not defined by core specification
 * - urlSchemes: (Deprecated usage) Optional list of allowed URL schemes including trailing colon, e.g. ['ws:', 'wss:'].
 *               If present, scheme-restricted URL validation is enforced.
 * - isUrl: When true (and urlSchemes absent) apply generic URL format validation only (any scheme allowed).
 *          Introduced to relax overly restrictive scheme lists for vendor variables like ConnectionUrl.
 */
export interface VariableMetadata {
  allowZero?: boolean
  characteristics?: { maxLimit?: number; minLimit?: number; supportsMonitoring?: boolean }
  component: OCPP20ComponentName | string
  dataType: DataEnumType
  defaultValue?: string
  description?: string
  dynamicValueResolver?: (ctx: { chargingStation: ChargingStation }) => string
  enumeration?: string[]
  instance?: string
  isUrl?: boolean
  max?: number
  maxLength?: number
  min?: number
  mutability: MutabilityEnumType
  persistence: PersistenceEnumType
  positive?: boolean
  postProcess?: (value: string, ctx: { chargingStation: ChargingStation }) => string
  rebootRequired?: boolean
  /**
   * Whether this variable is required per OCPP 2.0.1 spec (dm_components_vars.csv Required? column).
   * When true, a missing configuration key with no default triggers an error;
   * when false or omitted (default), it triggers a warning.
   */
  required?: boolean
  supportedAttributes: AttributeEnumType[]
  supportsTarget?: boolean
  unit?: OCPP20UnitEnumType
  urlSchemes?: string[]
  variable: VariableName
  vendorSpecific?: boolean
}

/**
 * KEY SCHEMES
 * 1. Primary registry key (internal map key): `${component}[.<instance>]::${variable}` (case sensitive)
 *    - Built with buildRegistryKey().
 * 2. Case-insensitive composite key (lookup convenience): `${component}[.<instance>].${variable}` all lower case
 *    - Built with buildCaseInsensitiveCompositeKey().
 * Rationale: Maintain original case for canonical metadata storage while offering tolerant lookups.
 * @param component - Component name.
 * @param variable - Variable name.
 * @param instance - Optional instance qualifier.
 * @returns Primary registry key string.
 */
function buildRegistryKey (
  component: OCPP20ComponentName | string,
  variable: string,
  instance?: string
): string {
  return `${component}${instance ? '.' + instance : ''}::${variable}`
}

// Hoisted regex patterns (avoid recreation per validation call)
const DECIMAL_PATTERN = /^-?\d+(?:\.\d+)?$/
const SIGNED_INTEGER_PATTERN = /^-?\d+$/
const DECIMAL_ONLY_PATTERN = /^-?\d+\.\d+$/

// Spec references policy:
// - CSV (dm_components_vars.csv) is the canonical source for standard variables.
// - Only add rationale comments where simulator intentionally restricts or extends (e.g. enumeration trimming, volatile choice).
// - Avoid verbose line or row numbers; keep comments concise.
export const VARIABLE_REGISTRY: Record<string, VariableMetadata> = {
  // AlignedDataCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.AlignedDataCtrlr, 'Available')]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'If this variable reports a value of true, Clock-Aligned Data is supported.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(
    OCPP20ComponentName.AlignedDataCtrlr,
    OCPP20OptionalVariableName.SendDuringIdle
  )]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If set to true, the Charging Station SHALL NOT send clock aligned meter values when a transaction is ongoing.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.SendDuringIdle,
  },
  [buildRegistryKey(OCPP20ComponentName.AlignedDataCtrlr, OCPP20OptionalVariableName.SignReadings)]:
    {
      component: OCPP20ComponentName.AlignedDataCtrlr,
      dataType: DataEnumType.boolean,
      defaultValue: 'false',
      description:
        'If set to true, the Charging Station SHALL include signed meter values in the SampledValueType in the MeterValuesRequest to the CSMS.',
      mutability: MutabilityEnumType.ReadWrite,
      persistence: PersistenceEnumType.Persistent,
      supportedAttributes: [AttributeEnumType.Actual],
      variable: OCPP20OptionalVariableName.SignReadings,
    },
  [buildRegistryKey(
    OCPP20ComponentName.AlignedDataCtrlr,
    OCPP20RequiredVariableName.AlignedDataInterval
  )]: {
    allowZero: true,
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: Constants.DEFAULT_ALIGNED_DATA_INTERVAL_SECONDS.toString(),
    description:
      'Size (in seconds) of the clock-aligned data interval within one UTC day, intended for MeterValuesRequest or transaction-scoped TransactionEventRequest emission.',
    max: Constants.SECONDS_PER_DAY,
    maxLength: 5,
    min: 0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.AlignedDataInterval,
  },
  [buildRegistryKey(OCPP20ComponentName.AlignedDataCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'If this variable reports a value of true, Clock-Aligned Data is enabled',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },
  [buildRegistryKey(OCPP20ComponentName.AlignedDataCtrlr, OCPP20RequiredVariableName.Measurands)]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
    description:
      'Clock-aligned measurand(s) to be included in MeterValuesRequest, every AlignedDataInterval seconds.',
    enumeration: [
      OCPP20MeasurandEnumType.CURRENT_EXPORT,
      OCPP20MeasurandEnumType.CURRENT_IMPORT,
      OCPP20MeasurandEnumType.CURRENT_OFFERED,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_EXPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.FREQUENCY,
      OCPP20MeasurandEnumType.POWER_ACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_FACTOR,
      OCPP20MeasurandEnumType.POWER_OFFERED,
      OCPP20MeasurandEnumType.POWER_REACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_IMPORT,
      OCPP20MeasurandEnumType.STATE_OF_CHARGE,
      OCPP20MeasurandEnumType.VOLTAGE,
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Measurands,
  },
  [buildRegistryKey(
    OCPP20ComponentName.AlignedDataCtrlr,
    OCPP20RequiredVariableName.TxEndedInterval
  )]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '900',
    description:
      'Size (in seconds) of the clock-aligned data interval, intended to be transmitted in the TransactionEventRequest (eventType = Ended) message.',
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.TxEndedInterval,
  },
  [buildRegistryKey(
    OCPP20ComponentName.AlignedDataCtrlr,
    OCPP20RequiredVariableName.TxEndedMeasurands
  )]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: `${OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER},${OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL},${OCPP20MeasurandEnumType.VOLTAGE}`,
    description:
      'Clock-aligned measurands to be included in the meterValues element of TransactionEventRequest (eventType = Ended), every SampledDataTxEndedInterval seconds from the start of the transaction.',
    enumeration: [
      OCPP20MeasurandEnumType.CURRENT_EXPORT,
      OCPP20MeasurandEnumType.CURRENT_IMPORT,
      OCPP20MeasurandEnumType.CURRENT_OFFERED,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_EXPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_REACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.FREQUENCY,
      OCPP20MeasurandEnumType.POWER_ACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_FACTOR,
      OCPP20MeasurandEnumType.POWER_OFFERED,
      OCPP20MeasurandEnumType.POWER_REACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_IMPORT,
      OCPP20MeasurandEnumType.STATE_OF_CHARGE,
      OCPP20MeasurandEnumType.VOLTAGE,
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TxEndedMeasurands,
  },
  [buildRegistryKey(
    OCPP20ComponentName.AlignedDataCtrlr,
    OCPP20VendorVariableName.SignUpdatedReadings
  )]: {
    component: OCPP20ComponentName.AlignedDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If set to true, the Charging Station SHALL include signed meter values in the TransactionEventRequest (Updated) for those measurands configured in AlignedDataTxUpdatedMeasurands. Only has effect if AlignedDataCtrlr.SignReadings is true.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.SignUpdatedReadings,
    vendorSpecific: true,
  },

  // AuthCacheCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.AuthCacheCtrlr, 'Available')]: {
    component: OCPP20ComponentName.AuthCacheCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Authorization caching is available, but not necessarily enabled.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCacheCtrlr, 'DisablePostAuthorize')]: {
    component: OCPP20ComponentName.AuthCacheCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'When set to true this variable disables the behavior to request authorization for an idToken that is stored in the cache with a status other than Accepted, as stated in C10.FR.03 and C12.FR.05.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'DisablePostAuthorize',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCacheCtrlr, 'LifeTime')]: {
    component: OCPP20ComponentName.AuthCacheCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '86400',
    description:
      'Indicates how long it takes until a token expires in the authorization cache since it is last used',
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'LifeTime',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCacheCtrlr, 'Policy')]: {
    component: OCPP20ComponentName.AuthCacheCtrlr,
    dataType: DataEnumType.OptionList,
    defaultValue: 'LRU',
    description:
      'Cache Entry Replacement Policy: least recently used, least frequently used, first in first out, other custom mechanism.',
    enumeration: ['LRU', 'LFU', 'FIFO', 'Custom'],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Policy',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCacheCtrlr, 'Storage')]: {
    characteristics: {
      maxLimit: 1048576, // 1MB default
    },
    component: OCPP20ComponentName.AuthCacheCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description:
      'Indicates the number of bytes currently used by the Authorization Cache. MaxLimit indicates the maximum number of bytes that can be used by the Authorization Cache.',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual, AttributeEnumType.MaxSet],
    unit: OCPP20UnitEnumType.BYTES,
    variable: 'Storage',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCacheCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.AuthCacheCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'If set to true, Authorization caching is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },

  // AuthCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.AuthCtrlr, 'AdditionalInfoItemsPerMessage')]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '10',
    description: 'Maximum number of AdditionalInfo items that can be sent in one message.',
    max: 100,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'AdditionalInfoItemsPerMessage',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCtrlr, 'DisableRemoteAuthorization')]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'When set to true, instructs the Charging Station to not issue any AuthorizationRequests but only use Authorization Cache and Local Authorization List.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'DisableRemoteAuthorization',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCtrlr, 'OfflineTxForUnknownIdEnabled')]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Support for unknown offline transactions.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'OfflineTxForUnknownIdEnabled',
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCtrlr, OCPP20OptionalVariableName.MasterPassGroupId)]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.string,
    description:
      'IdTokens that have this id as groupId belong to the Master Pass Group. They can stop any ongoing transaction but cannot start transactions.',
    maxLength: 36,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.MasterPassGroupId,
  },
  [buildRegistryKey(
    OCPP20ComponentName.AuthCtrlr,
    OCPP20RequiredVariableName.AuthorizeRemoteStart
  )]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Whether remote start requires authorization.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.AuthorizeRemoteStart,
  },
  [buildRegistryKey(OCPP20ComponentName.AuthCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description:
      'If set to false, no authorization is done before starting a transaction or when reading an idToken.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },
  [buildRegistryKey(
    OCPP20ComponentName.AuthCtrlr,
    OCPP20RequiredVariableName.LocalAuthorizationOffline
  )]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Start transaction offline for locally authorized identifiers.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.LocalAuthorizationOffline,
  },
  [buildRegistryKey(
    OCPP20ComponentName.AuthCtrlr,
    OCPP20RequiredVariableName.LocalPreAuthorization
  )]: {
    component: OCPP20ComponentName.AuthCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Start transaction locally without waiting for CSMS authorization.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.LocalPreAuthorization,
  },

  // CHAdeMOCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'AutoManufacturerCode')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description: "Auto manufacturer code (H'700.0)",
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'AutoManufacturerCode',
  },
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'CHAdeMOProtocolNumber')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '66048',
    description: "CHAdeMO protocol number (H'102.0)",
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'CHAdeMOProtocolNumber',
  },
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'DynamicControl')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: "Vehicle is compatible with dynamic control (H'110.0.0)",
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'DynamicControl',
  },
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'HighCurrentControl')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: "Vehicle is compatible with high current control (H'110.0.1)",
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'HighCurrentControl',
  },
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'HighVoltageControl')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: "Vehicle is compatible with high voltage control (H'110.1.2)",
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'HighVoltageControl',
  },
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'SelftestActive')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Self-test is active or self-test is started by setting to true.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'SelftestActive',
  },
  [buildRegistryKey(OCPP20ComponentName.CHAdeMOCtrlr, 'VehicleStatus')]: {
    component: OCPP20ComponentName.CHAdeMOCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: "Vehicle status (H'102.5.3)",
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'VehicleStatus',
  },

  // ChargingStation Component
  [buildRegistryKey(OCPP20ComponentName.ChargingStation, 'AllowNewSessionsPendingFirmwareUpdate')]:
    {
      component: OCPP20ComponentName.ChargingStation,
      dataType: DataEnumType.boolean,
      defaultValue: 'false',
      description:
        'Indicates whether new sessions can be started on EVSEs while Charging Station is waiting for all EVSEs to become Available in order to start a pending firmware update.',
      mutability: MutabilityEnumType.ReadWrite,
      persistence: PersistenceEnumType.Persistent,
      supportedAttributes: [AttributeEnumType.Actual],
      variable: 'AllowNewSessionsPendingFirmwareUpdate',
    },
  [buildRegistryKey(OCPP20ComponentName.ChargingStation, 'Available')]: {
    component: OCPP20ComponentName.ChargingStation,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Component exists (ChargingStation level).',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.ChargingStation, 'SupplyPhases')]: {
    component: OCPP20ComponentName.ChargingStation,
    dataType: DataEnumType.integer,
    defaultValue: '3',
    description: 'Number of alternating current phases connected/available.',
    max: 3,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'SupplyPhases',
  },
  [buildRegistryKey(
    OCPP20ComponentName.ChargingStation,
    OCPP20DeviceInfoVariableName.AvailabilityState
  )]: {
    component: OCPP20ComponentName.ChargingStation,
    dataType: DataEnumType.OptionList,
    defaultValue: OCPP20OperationalStatusEnumType.Operative,
    description: 'Current availability state for the ChargingStation.',
    enumeration: [
      OCPP20OperationalStatusEnumType.Operative,
      OCPP20OperationalStatusEnumType.Inoperative,
    ],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20DeviceInfoVariableName.AvailabilityState,
  },
  [buildRegistryKey(OCPP20ComponentName.ChargingStation, OCPP20DeviceInfoVariableName.Model)]: {
    component: OCPP20ComponentName.ChargingStation,
    dataType: DataEnumType.string,
    description: 'Charging station model as reported in BootNotification.',
    maxLength: 50,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20DeviceInfoVariableName.Model,
  },
  [buildRegistryKey(OCPP20ComponentName.ChargingStation, OCPP20DeviceInfoVariableName.VendorName)]:
    {
      component: OCPP20ComponentName.ChargingStation,
      dataType: DataEnumType.string,
      description: 'Charging station vendor name as reported in BootNotification.',
      maxLength: 50,
      mutability: MutabilityEnumType.ReadOnly,
      persistence: PersistenceEnumType.Persistent,
      supportedAttributes: [AttributeEnumType.Actual],
      variable: OCPP20DeviceInfoVariableName.VendorName,
    },
  [buildRegistryKey(
    OCPP20ComponentName.ChargingStation,
    OCPP20OptionalVariableName.WebSocketPingInterval
  )]: {
    allowZero: true,
    component: OCPP20ComponentName.ChargingStation,
    dataType: DataEnumType.integer,
    defaultValue: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS.toString(),
    description:
      'Interval in seconds between WebSocket ping (keep-alive) frames. 0 disables pings.',
    max: 3600,
    maxLength: 10,
    min: 0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20OptionalVariableName.WebSocketPingInterval,
    vendorSpecific: true,
  },
  [buildRegistryKey(OCPP20ComponentName.ChargingStation, OCPP20VendorVariableName.ConnectionUrl)]: {
    component: OCPP20ComponentName.ChargingStation,
    dataType: DataEnumType.string,
    defaultValue: OCPP20Constants.DEFAULT_CONNECTION_URL,
    description: 'Central system connection URL.',
    isUrl: true,
    maxLength: 512,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.ConnectionUrl,
    vendorSpecific: true,
  },

  // ClockCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, 'NextTimeOffsetTransitionDateTime')]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.dateTime,
    description: 'Date time of the next time offset transition.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'NextTimeOffsetTransitionDateTime',
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, 'NtpServerUri')]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.string,
    description: 'This contains the address of the NTP server.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'NtpServerUri',
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, 'NtpSource')]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.OptionList,
    description:
      'When an NTP client is implemented, this variable can be used to configure the client',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'NtpSource',
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, 'TimeAdjustmentReportingThreshold')]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.integer,
    description:
      'If set, then time adjustments with an absolute value in seconds larger than this need to be reported as a security event SettingSystemTime',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'TimeAdjustmentReportingThreshold',
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, 'TimeOffset')]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.string,
    description:
      'A Time Offset with respect to Coordinated Universal Time (aka UTC or Greenwich Mean Time) in the form of an [RFC3339] time (zone) offset suffix, including the mandatory "+" or "-" prefix.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'TimeOffset',
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, 'TimeZone')]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.string,
    description:
      'Configured current local time zone in the format: "Europe/Oslo", "Asia/Singapore" etc. For display purposes.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'TimeZone',
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, OCPP20RequiredVariableName.DateTime)]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.dateTime,
    description: 'Contains the current date and time (ClockCtrlr).',
    dynamicValueResolver: () => new Date().toISOString(),
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.DateTime,
  },
  [buildRegistryKey(OCPP20ComponentName.ClockCtrlr, OCPP20RequiredVariableName.TimeSource)]: {
    component: OCPP20ComponentName.ClockCtrlr,
    dataType: DataEnumType.SequenceList,
    defaultValue: 'NTP,GPS,RealTimeClock,Heartbeat',
    description: 'Ordered list of clock sources by preference.',
    enumeration: [
      'Heartbeat',
      'NTP',
      'GPS',
      'RealTimeClock',
      'MobileNetwork',
      'RadioTimeTransmitter',
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TimeSource,
  },

  // DeviceDataCtrlr Component
  // Value size family per OCPP 2.0.1 §2.1.20-21: ConfigurationValueSize (SetVariable input cap, 1000), ReportingValueSize (GetVariable output cap, 2500). ValueSize is OCPP 2.1 (broadest umbrella, capped at reporting size).
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20OptionalVariableName.ConfigurationValueSize
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE.toString(),
    description: 'Maximum size allowed for configuration values when setting.',
    max: OCPP20Constants.MAX_CONFIGURATION_VALUE_SIZE,
    maxLength: 5,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.CHARS,
    variable: OCPP20OptionalVariableName.ConfigurationValueSize,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20OptionalVariableName.ReportingValueSize
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: OCPP20Constants.MAX_REPORTING_VALUE_SIZE.toString(),
    description: 'Maximum size of reported values.',
    max: OCPP20Constants.MAX_REPORTING_VALUE_SIZE,
    maxLength: 5,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.CHARS,
    variable: OCPP20OptionalVariableName.ReportingValueSize,
  },
  [buildRegistryKey(OCPP20ComponentName.DeviceDataCtrlr, OCPP20OptionalVariableName.ValueSize)]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: OCPP20Constants.MAX_REPORTING_VALUE_SIZE.toString(),
    description: 'Maximum size for any stored or reported value.',
    max: OCPP20Constants.MAX_REPORTING_VALUE_SIZE,
    maxLength: 5,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.CHARS,
    variable: OCPP20OptionalVariableName.ValueSize,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a message.',
    max: 65535,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
    vendorSpecific: true,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage,
    'GetReport'
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a GetReport message.',
    instance: 'GetReport',
    max: 65535,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage,
    OCPP20IncomingRequestCommand.GET_VARIABLES
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a GetVariables message.',
    instance: OCPP20IncomingRequestCommand.GET_VARIABLES,
    max: 65535,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage,
    OCPP20IncomingRequestCommand.SET_VARIABLES
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a SetVariables message.',
    instance: OCPP20IncomingRequestCommand.SET_VARIABLES,
    max: 65535,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.ItemsPerMessage,
    'GetReport'
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '32',
    description: 'Maximum ComponentVariable entries in a GetReport message.',
    instance: 'GetReport',
    max: 256,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ItemsPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.ItemsPerMessage,
    OCPP20IncomingRequestCommand.GET_VARIABLES
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '32',
    description: 'Maximum ComponentVariable entries in a GetVariables message.',
    instance: OCPP20IncomingRequestCommand.GET_VARIABLES,
    max: 256,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ItemsPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.DeviceDataCtrlr,
    OCPP20RequiredVariableName.ItemsPerMessage,
    OCPP20IncomingRequestCommand.SET_VARIABLES
  )]: {
    component: OCPP20ComponentName.DeviceDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '32',
    description: 'Maximum ComponentVariable entries in a SetVariables message.',
    instance: OCPP20IncomingRequestCommand.SET_VARIABLES,
    max: 256,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ItemsPerMessage,
  },

  // DisplayMessageCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.DisplayMessageCtrlr, 'DisplayMessages')]: {
    component: OCPP20ComponentName.DisplayMessageCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description:
      'Amount of different messages that are currently configured in this Charging Station, via SetDisplayMessageRequest.',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'DisplayMessages',
  },
  [buildRegistryKey(OCPP20ComponentName.DisplayMessageCtrlr, 'SupportedFormats')]: {
    component: OCPP20ComponentName.DisplayMessageCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: 'ASCII,UTF8',
    description: 'List of message formats supported by this Charging Station.',
    enumeration: [
      OCPP20MessageFormatEnumType.ASCII,
      OCPP20MessageFormatEnumType.HTML,
      OCPP20MessageFormatEnumType.URI,
      OCPP20MessageFormatEnumType.UTF8,
    ],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'SupportedFormats',
  },
  [buildRegistryKey(OCPP20ComponentName.DisplayMessageCtrlr, 'SupportedPriorities')]: {
    component: OCPP20ComponentName.DisplayMessageCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: 'AlwaysFront,InFront,NormalCycle',
    description: 'List of the priorities supported by this Charging Station.',
    enumeration: ['AlwaysFront', 'InFront', 'NormalCycle'],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'SupportedPriorities',
  },

  // EVSE Component
  [buildRegistryKey(OCPP20ComponentName.EVSE, 'Available')]: {
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Component exists',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.EVSE, 'EvseId')]: {
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.string,
    defaultValue: '1',
    description:
      'The name of the EVSE in the string format as required by ISO 15118 and IEC 63119-2.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'EvseId',
  },
  [buildRegistryKey(OCPP20ComponentName.EVSE, 'ISO15118EvseId')]: {
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.string,
    defaultValue: 'DE*ICE*E*1234567890*1',
    description:
      'The name of the EVSE in the string format as required by ISO 15118 and IEC 63119-2.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ISO15118EvseId',
  },
  [buildRegistryKey(OCPP20ComponentName.EVSE, 'Power')]: {
    characteristics: {
      maxLimit: 22000, // 22kW default
    },
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.decimal,
    defaultValue: '0',
    description: 'The maximum power that this EVSE can provide and instantaneous power',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual, AttributeEnumType.MaxSet],
    supportsTarget: false,
    unit: OCPP20UnitEnumType.WATT,
    variable: 'Power',
  },
  [buildRegistryKey(OCPP20ComponentName.EVSE, 'SupplyPhases')]: {
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.integer,
    defaultValue: '3',
    description: 'Number of alternating current phases connected/available.',
    max: 3,
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'SupplyPhases',
  },
  [buildRegistryKey(OCPP20ComponentName.EVSE, OCPP20DeviceInfoVariableName.AvailabilityState)]: {
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.OptionList,
    defaultValue: OCPP20OperationalStatusEnumType.Operative,
    description: 'This variable reports current availability state for the EVSE',
    enumeration: [
      OCPP20OperationalStatusEnumType.Operative,
      OCPP20OperationalStatusEnumType.Inoperative,
    ],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20DeviceInfoVariableName.AvailabilityState,
  },
  [buildRegistryKey(OCPP20ComponentName.EVSE, OCPP20OptionalVariableName.AllowReset)]: {
    component: OCPP20ComponentName.EVSE,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Can be used to announce that an EVSE can be reset individually',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.AllowReset,
  },

  // FirmwareCtrlr Component
  [buildRegistryKey(
    OCPP20ComponentName.FirmwareCtrlr,
    OCPP20VendorVariableName.SimulateSignatureVerificationFailure
  )]: {
    component: OCPP20ComponentName.FirmwareCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'When true, firmware signature verification is simulated as failed (L01.FR.03/L01.FR.04).',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.SimulateSignatureVerificationFailure,
    vendorSpecific: true,
  },

  // FiscalMetering Component
  [buildRegistryKey(OCPP20ComponentName.FiscalMetering, OCPP20VendorVariableName.PublicKey)]: {
    component: OCPP20ComponentName.FiscalMetering,
    dataType: DataEnumType.string,
    defaultValue: '',
    description:
      'Public key for the fiscal meter connected to the EVSE. The raw hex key value; the OCA oca:base16:asn1:<key> encoding and Base64 are applied by the signing implementation.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.PublicKey,
    vendorSpecific: true,
  },
  [buildRegistryKey(OCPP20ComponentName.FiscalMetering, OCPP20VendorVariableName.SigningMethod)]: {
    component: OCPP20ComponentName.FiscalMetering,
    dataType: DataEnumType.string,
    defaultValue: SigningMethodEnumType.ECDSA_secp256r1_SHA256,
    description:
      'Method used to create the digital signature for signed meter values. See OCA Application Note v1.0 Table 12 for valid values.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.SigningMethod,
    vendorSpecific: true,
  },

  // ISO15118Ctrlr Component
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'CentralContractValidationAllowed')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable exists and has the value true, then Charging Station can provide a contract certificate that it cannot validate, to the CSMS for validation as part of the AuthorizeRequest.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'CentralContractValidationAllowed',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'ContractCertificateInstallationEnabled')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable is true, then ISO 15118 contract certificate installation/update as described by use case M01 - Certificate installation EV and M02 - Certificate Update EV is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ContractCertificateInstallationEnabled',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'ContractValidationOffline')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable is true, then Charging Station will try to validate a contract certificate when it is offline',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ContractValidationOffline',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'CountryName')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.string,
    defaultValue: 'DE',
    description:
      'The countryName of the SECC in the ISO 3166-1 format. It is used as the countryName (C) of the SECC leaf certificate.',
    maxLength: 2,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'CountryName',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'MaxScheduleEntries')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.integer,
    defaultValue: '24',
    description: 'Maximum number of allowed schedule periods.',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'MaxScheduleEntries',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'PnCEnabled')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable is true, then ISO 15118 plug and charge as described by use case C07 - Authorization using Contract Certificates is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'PnCEnabled',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'RequestedEnergyTransferMode')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.OptionList,
    defaultValue: 'DC_extended',
    description: 'The requested energy transfer mode.',
    enumeration: [
      'AC_single_phase_core',
      'AC_three_phase_core',
      'DC_core',
      'DC_extended',
      'DC_combo_core',
      'DC_unique',
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'RequestedEnergyTransferMode',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'RequestMeteringReceipt')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'If true, then Charging Station shall request a metering receipt from EV.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'RequestMeteringReceipt',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'SeccId')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.string,
    defaultValue: 'DE*ICE*E*1234567890',
    description: 'The ID of the SECC in string format as defined by ISO15118.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'SeccId',
  },
  [buildRegistryKey(OCPP20ComponentName.ISO15118Ctrlr, 'V2GCertificateInstallationEnabled')]: {
    component: OCPP20ComponentName.ISO15118Ctrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable is true, then ISO 15118 V2G Charging Station certificate installation as described by use case A02 - Update Charging Station Certificate by request of CSMS and A03 - Update Charging Station Certificate initiated by the Charging Station is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'V2GCertificateInstallationEnabled',
  },

  // LocalAuthListCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.LocalAuthListCtrlr, 'Available')]: {
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Local Authorization List is available.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.LocalAuthListCtrlr, 'DisablePostAuthorize')]: {
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'When set to true this variable disables the behavior to request authorization for an idToken that is stored in the local authorization list with a status other than Accepted, as stated in C14.FR.03.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'DisablePostAuthorize',
  },
  [buildRegistryKey(OCPP20ComponentName.LocalAuthListCtrlr, 'Storage')]: {
    characteristics: {
      maxLimit: 1048576, // 1MB default
    },
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description:
      'Indicates the number of bytes currently used by the Local Authorization List. MaxLimit indicates the maximum number of bytes that can be used by the Local Authorization List.',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual, AttributeEnumType.MaxSet],
    unit: OCPP20UnitEnumType.BYTES,
    variable: 'Storage',
  },
  [buildRegistryKey(
    OCPP20ComponentName.LocalAuthListCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage
  )]: {
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a SendLocalList message.',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
  },
  [buildRegistryKey(OCPP20ComponentName.LocalAuthListCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable exists and reports a value of true, Local Authorization List is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },
  [buildRegistryKey(OCPP20ComponentName.LocalAuthListCtrlr, OCPP20RequiredVariableName.Entries)]: {
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description: 'Amount of IdTokens currently in the Local Authorization List',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Entries,
  },
  [buildRegistryKey(
    OCPP20ComponentName.LocalAuthListCtrlr,
    OCPP20RequiredVariableName.ItemsPerMessage
  )]: {
    component: OCPP20ComponentName.LocalAuthListCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '100',
    description: 'Maximum number of records in SendLocalList',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ItemsPerMessage,
  },

  // MonitoringCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, 'ActiveMonitoringBase')]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.OptionList,
    defaultValue: 'All',
    description:
      'Shows the currently used MonitoringBase. Valid values according MonitoringBaseEnumType: All, FactoryDefault, HardwiredOnly.',
    enumeration: ['All', 'FactoryDefault', 'HardwiredOnly'],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ActiveMonitoringBase',
  },
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, 'ActiveMonitoringLevel')]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '9',
    description:
      'Shows the currently used MonitoringLevel. Valid values are severity levels of SetMonitoringLevelRequest: 0-9.',
    max: 9,
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ActiveMonitoringLevel',
  },
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, 'Available')]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Whether monitoring is available',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, 'MonitoringBase')]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.OptionList,
    defaultValue: 'All',
    description: 'Currently used monitoring base (readonly)',
    enumeration: ['All', 'FactoryDefault', 'HardwiredOnly'],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'MonitoringBase',
  },
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, 'MonitoringLevel')]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '9',
    description: 'Currently used monitoring level (readonly)',
    max: 9,
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'MonitoringLevel',
  },
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, 'OfflineQueuingSeverity')]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '5',
    description:
      'When set and the Charging Station is offline, the Charging Station shall queue any notifyEventRequest messages triggered by a monitor with a severity number equal to or lower than the severity configured here.',
    max: 9,
    min: 0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'OfflineQueuingSeverity',
  },
  [buildRegistryKey(
    OCPP20ComponentName.MonitoringCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage,
    'ClearVariableMonitoring'
  )]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a ClearVariableMonitoring message.',
    instance: 'ClearVariableMonitoring',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.MonitoringCtrlr,
    OCPP20RequiredVariableName.BytesPerMessage,
    'SetVariableMonitoring'
  )]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '8192',
    description: 'Maximum number of bytes in a SetVariableMonitoring message',
    instance: 'SetVariableMonitoring',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.BytesPerMessage,
  },
  [buildRegistryKey(OCPP20ComponentName.MonitoringCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Whether monitoring is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },
  [buildRegistryKey(
    OCPP20ComponentName.MonitoringCtrlr,
    OCPP20RequiredVariableName.ItemsPerMessage,
    'ClearVariableMonitoring'
  )]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '100',
    description: 'Maximum number of IDs in a ClearVariableMonitoringRequest.',
    instance: 'ClearVariableMonitoring',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ItemsPerMessage,
  },
  [buildRegistryKey(
    OCPP20ComponentName.MonitoringCtrlr,
    OCPP20RequiredVariableName.ItemsPerMessage,
    'SetVariableMonitoring'
  )]: {
    component: OCPP20ComponentName.MonitoringCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '100',
    description:
      'Maximum number of setMonitoringData elements that can be sent in one setVariableMonitoringRequest message.',
    instance: 'SetVariableMonitoring',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ItemsPerMessage,
  },

  // OCPPCommCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.OCPPCommCtrlr, 'ActiveNetworkProfile')]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.string,
    description:
      'Indicates the configuration profile the station uses at that moment to connect to the network.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ActiveNetworkProfile',
  },
  [buildRegistryKey(OCPP20ComponentName.OCPPCommCtrlr, 'FieldLength')]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    description:
      'This variable is used to report the length of <field> in <message> when it is larger than the length that is defined in the standard OCPP message schema.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'FieldLength',
  },
  [buildRegistryKey(OCPP20ComponentName.OCPPCommCtrlr, 'QueueAllMessages')]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'When this variable is set to true, the Charging Station will queue all message until they are delivered to the CSMS.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'QueueAllMessages',
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20OptionalVariableName.HeartbeatInterval
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: millisecondsToSeconds(Constants.DEFAULT_HEARTBEAT_INTERVAL_MS).toString(),
    description: 'Interval between Heartbeat messages.',
    max: 86400,
    maxLength: 10,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20OptionalVariableName.HeartbeatInterval,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20OptionalVariableName.PublicKeyWithSignedMeterValue
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.OptionList,
    defaultValue: PublicKeyWithSignedMeterValueEnumType.Never,
    description:
      'This Configuration Variable can be used to configure whether a public key needs to be sent with a signed meter value.',
    enumeration: Object.values(PublicKeyWithSignedMeterValueEnumType),
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.PublicKeyWithSignedMeterValue,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20OptionalVariableName.RetryBackOffRandomRange
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    description:
      'When the Charging Station is reconnecting, after a connection loss, it will use this variable as the maximum value for the random part of the back-off time',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.RetryBackOffRandomRange,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20OptionalVariableName.RetryBackOffRepeatTimes
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    description:
      'When the Charging Station is reconnecting, after a connection loss, it will use this variable for the amount of times it will double the previous back-off time.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.RetryBackOffRepeatTimes,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20OptionalVariableName.RetryBackOffWaitMinimum
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    description:
      'When the Charging Station is reconnecting, after a connection loss, it will use this variable as the minimum back-off time, the first time it tries to reconnect.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.RetryBackOffWaitMinimum,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20OptionalVariableName.WebSocketPingInterval
  )]: {
    allowZero: true,
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: Constants.DEFAULT_WS_PING_INTERVAL_SECONDS.toString(),
    description:
      '0 disables client side websocket Ping/Pong. Positive values are interpreted as number of seconds between pings. Negative values are not allowed.',
    min: 0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20OptionalVariableName.WebSocketPingInterval,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.FileTransferProtocols
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: 'HTTPS,FTPS,SFTP',
    description: 'Supported file transfer protocols.',
    enumeration: ['HTTP', 'HTTPS', 'FTP', 'FTPS', 'SFTP'],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.FileTransferProtocols,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.MessageAttemptInterval,
    OCPP20RequestCommand.TRANSACTION_EVENT
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '5',
    description: 'Interval (seconds) between retry attempts for TransactionEvent messages.',
    instance: OCPP20RequestCommand.TRANSACTION_EVENT,
    max: 3600,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.MessageAttemptInterval,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.MessageAttempts,
    OCPP20RequestCommand.TRANSACTION_EVENT
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '3',
    description: 'Maximum number of TransactionEvent message attempts, including the initial send.',
    instance: OCPP20RequestCommand.TRANSACTION_EVENT,
    max: 10,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.MessageAttempts,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.MessageTimeout,
    'Default'
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: Constants.DEFAULT_MESSAGE_TIMEOUT_SECONDS.toString(),
    description: 'Timeout (in seconds) waiting for responses to general OCPP messages.',
    instance: 'Default',
    max: 3600,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.MessageTimeout,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.NetworkConfigurationPriority
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.string,
    defaultValue: '1,2,3',
    description: 'Comma separated ordered list of network profile priorities.',
    enumeration: ['1', '2', '3'],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.NetworkConfigurationPriority,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.NetworkProfileConnectionAttempts
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '3',
    description: 'Connection attempts before switching profile.',
    max: 100,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.NetworkProfileConnectionAttempts,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.OfflineThreshold
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '300',
    description: 'Offline duration threshold for status refresh.',
    max: 86400,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.OfflineThreshold,
  },
  [buildRegistryKey(OCPP20ComponentName.OCPPCommCtrlr, OCPP20RequiredVariableName.ResetRetries)]: {
    allowZero: true,
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '2',
    description: 'Number of times to retry a reset.',
    max: 10,
    min: 0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.ResetRetries,
  },
  [buildRegistryKey(
    OCPP20ComponentName.OCPPCommCtrlr,
    OCPP20RequiredVariableName.UnlockOnEVSideDisconnect
  )]: {
    component: OCPP20ComponentName.OCPPCommCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Unlock cable when unplugged at EV side.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.UnlockOnEVSideDisconnect,
  },

  // ReservationCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.ReservationCtrlr, 'Available')]: {
    component: OCPP20ComponentName.ReservationCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Whether reservation is supported.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(
    OCPP20ComponentName.ReservationCtrlr,
    OCPP20OptionalVariableName.NonEvseSpecific
  )]: {
    component: OCPP20ComponentName.ReservationCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this configuration variable is present and set to true: Charging Station supports Reservation where EVSE id is not specified.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.NonEvseSpecific,
  },
  [buildRegistryKey(OCPP20ComponentName.ReservationCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.ReservationCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Whether reservation is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },

  // SampledDataCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.SampledDataCtrlr, 'Available')]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'If this variable reports a value of true, Sampled Data is supported',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.SampledDataCtrlr, 'RegisterValuesWithoutPhases')]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If this variable reports a value of true, then meter values of measurand Energy.Active.Import.Register will only report the total energy over all phases without reporting the individual phase values.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'RegisterValuesWithoutPhases',
  },
  [buildRegistryKey(OCPP20ComponentName.SampledDataCtrlr, OCPP20MeasurandEnumType.CURRENT_IMPORT)]:
    {
      component: OCPP20ComponentName.SampledDataCtrlr,
      dataType: DataEnumType.decimal,
      description: 'Instantaneous import current (A).',
      dynamicValueResolver: () => '0',
      mutability: MutabilityEnumType.ReadOnly,
      persistence: PersistenceEnumType.Volatile,
      supportedAttributes: [AttributeEnumType.Actual],
      unit: OCPP20UnitEnumType.AMP,
      variable: OCPP20MeasurandEnumType.CURRENT_IMPORT,
      vendorSpecific: true,
    },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.decimal,
    description: 'Cumulative active energy imported (Wh).',
    dynamicValueResolver: () => '0',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.WATT_HOUR,
    variable: OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
    vendorSpecific: true,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.decimal,
    description: 'Instantaneous active power import (W).',
    dynamicValueResolver: () => '0',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.WATT,
    variable: OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT,
    vendorSpecific: true,
  },
  [buildRegistryKey(OCPP20ComponentName.SampledDataCtrlr, OCPP20MeasurandEnumType.VOLTAGE)]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.decimal,
    description: 'RMS voltage (V).',
    dynamicValueResolver: () => '230',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.VOLT,
    variable: OCPP20MeasurandEnumType.VOLTAGE,
    vendorSpecific: true,
  },
  [buildRegistryKey(OCPP20ComponentName.SampledDataCtrlr, OCPP20OptionalVariableName.SignReadings)]:
    {
      component: OCPP20ComponentName.SampledDataCtrlr,
      dataType: DataEnumType.boolean,
      defaultValue: 'false',
      description:
        'If set to true, the Charging Station SHALL include signed meter values in the TransactionEventRequest to the CSMS',
      mutability: MutabilityEnumType.ReadWrite,
      persistence: PersistenceEnumType.Persistent,
      supportedAttributes: [AttributeEnumType.Actual],
      variable: OCPP20OptionalVariableName.SignReadings,
    },
  [buildRegistryKey(OCPP20ComponentName.SampledDataCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'If this variable reports a value of true, Sampled Data is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxEndedInterval
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '60',
    description:
      'Interval between sampling of metering data, intended to be transmitted in the TransactionEventRequest (eventType = Ended) message.',
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.TxEndedInterval,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxEndedMeasurands
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.MemberList,
    // Default includes cumulative energy and interval energy plus voltage for billing context
    defaultValue: `${OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER},${OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL},${OCPP20MeasurandEnumType.VOLTAGE}`,
    description: 'Measurands sampled at transaction end.',
    enumeration: [
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_ACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_OFFERED,
      OCPP20MeasurandEnumType.CURRENT_IMPORT,
      OCPP20MeasurandEnumType.CURRENT_EXPORT,
      OCPP20MeasurandEnumType.VOLTAGE,
      OCPP20MeasurandEnumType.FREQUENCY,
      OCPP20MeasurandEnumType.STATE_OF_CHARGE,
      OCPP20MeasurandEnumType.POWER_FACTOR,
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TxEndedMeasurands,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxStartedMeasurands
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: `${OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER},${OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT},${OCPP20MeasurandEnumType.VOLTAGE}`,
    description: 'Measurands sampled at transaction start.',
    enumeration: [
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_ACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_OFFERED,
      OCPP20MeasurandEnumType.CURRENT_IMPORT,
      OCPP20MeasurandEnumType.CURRENT_EXPORT,
      OCPP20MeasurandEnumType.VOLTAGE,
      OCPP20MeasurandEnumType.FREQUENCY,
      OCPP20MeasurandEnumType.STATE_OF_CHARGE,
      OCPP20MeasurandEnumType.POWER_FACTOR,
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TxStartedMeasurands,
  },
  // Volatile rationale: sampling interval affects runtime only; simulator does not persist across restarts.
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxUpdatedInterval
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: Constants.DEFAULT_TX_UPDATED_INTERVAL_SECONDS.toString(),
    description:
      'Interval between sampling of metering data for Updated TransactionEvent messages.',
    max: 3600,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Volatile,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.TxUpdatedInterval,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20RequiredVariableName.TxUpdatedMeasurands
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: `${OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER},${OCPP20MeasurandEnumType.CURRENT_IMPORT},${OCPP20MeasurandEnumType.VOLTAGE}`,
    description: 'Measurands included in periodic updates.',
    enumeration: [
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_REGISTER,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_IMPORT_INTERVAL,
      OCPP20MeasurandEnumType.ENERGY_ACTIVE_EXPORT_REGISTER,
      OCPP20MeasurandEnumType.POWER_ACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_ACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_IMPORT,
      OCPP20MeasurandEnumType.POWER_REACTIVE_EXPORT,
      OCPP20MeasurandEnumType.POWER_OFFERED,
      OCPP20MeasurandEnumType.CURRENT_IMPORT,
      OCPP20MeasurandEnumType.CURRENT_EXPORT,
      OCPP20MeasurandEnumType.VOLTAGE,
      OCPP20MeasurandEnumType.FREQUENCY,
      OCPP20MeasurandEnumType.STATE_OF_CHARGE,
      OCPP20MeasurandEnumType.POWER_FACTOR,
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TxUpdatedMeasurands,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20VendorVariableName.SignStartedReadings
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If set to true, the Charging Station SHALL include signed meter values in the TransactionEventRequest (Started or Updated) to the CSMS for those measurands configured in SampledDataTxStartedMeasurands.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.SignStartedReadings,
    vendorSpecific: true,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SampledDataCtrlr,
    OCPP20VendorVariableName.SignUpdatedReadings
  )]: {
    component: OCPP20ComponentName.SampledDataCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If set to true, the Charging Station SHALL include signed meter values in the TransactionEventRequest (Updated) to the CSMS for those measurands configured in SampledDataTxUpdatedMeasurands. This setting only has an effect if SampledDataCtrlr.SignReadings is set to true.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.SignUpdatedReadings,
    vendorSpecific: true,
  },

  // SecurityCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.SecurityCtrlr, 'AdditionalRootCertificateCheck')]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Required for all security profiles except profile 1.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'AdditionalRootCertificateCheck',
  },
  [buildRegistryKey(OCPP20ComponentName.SecurityCtrlr, 'BasicAuthPassword')]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.string,
    description: 'The basic authentication password is used for HTTP Basic Authentication.',
    mutability: MutabilityEnumType.WriteOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'BasicAuthPassword',
  },
  [buildRegistryKey(OCPP20ComponentName.SecurityCtrlr, 'Identity')]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.string,
    description: 'The Charging Station identity.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Identity',
  },
  [buildRegistryKey(
    OCPP20ComponentName.SecurityCtrlr,
    OCPP20OptionalVariableName.CertSigningRepeatTimes
  )]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '3',
    description:
      'Number of times to resend a SignCertificateRequest when CSMS does nor return a signed certificate.',
    min: 0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.CertSigningRepeatTimes,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SecurityCtrlr,
    OCPP20OptionalVariableName.CertSigningWaitMinimum
  )]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '60',
    description:
      'Seconds to wait before generating another CSR in case CSMS does not return a signed certificate.',
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20OptionalVariableName.CertSigningWaitMinimum,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SecurityCtrlr,
    OCPP20OptionalVariableName.MaxCertificateChainSize
  )]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.integer,
    description:
      "Limit of the size of the 'certificateChain' field from the CertificateSignedRequest",
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20OptionalVariableName.MaxCertificateChainSize,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SecurityCtrlr,
    OCPP20RequiredVariableName.CertificateEntries
  )]: {
    allowZero: true,
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description: 'Count of installed certificates.',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.CertificateEntries,
  },
  [buildRegistryKey(
    OCPP20ComponentName.SecurityCtrlr,
    OCPP20RequiredVariableName.OrganizationName
  )]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.string,
    defaultValue: 'ChangeMeOrg',
    description: 'Organization name for client certificate subject.',
    maxLength: 128,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    rebootRequired: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.OrganizationName,
  },
  // Enumeration limited to profiles 1..3 commonly used; spec allows additional profiles via extensions.
  [buildRegistryKey(OCPP20ComponentName.SecurityCtrlr, OCPP20RequiredVariableName.SecurityProfile)]:
    {
      component: OCPP20ComponentName.SecurityCtrlr,
      dataType: DataEnumType.integer,
      defaultValue: '1',
      description: 'Selected security profile.',
      enumeration: ['1', '2', '3'],
      max: 3,
      maxLength: 1,
      min: 1,
      mutability: MutabilityEnumType.ReadWrite,
      persistence: PersistenceEnumType.Persistent,
      positive: true,
      rebootRequired: true,
      required: true,
      supportedAttributes: [AttributeEnumType.Actual],
      variable: OCPP20RequiredVariableName.SecurityProfile,
    },
  // Vendor-specific write-only placeholder to exercise WriteOnly path.
  [buildRegistryKey(
    OCPP20ComponentName.SecurityCtrlr,
    OCPP20VendorVariableName.CertificatePrivateKey
  )]: {
    component: OCPP20ComponentName.SecurityCtrlr,
    dataType: DataEnumType.string,
    description: 'Private key material upload placeholder; write-only for security.',
    maxLength: 2048,
    mutability: MutabilityEnumType.WriteOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20VendorVariableName.CertificatePrivateKey,
    vendorSpecific: true,
  },

  // SmartChargingCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'ACPhaseSwitchingSupported')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'This variable can be used to indicate an on-load/in-transaction capability. If defined and true, this EVSE supports the selection of which phase to use for 1 phase AC charging.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ACPhaseSwitchingSupported',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'Available')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Whether smart charging is supported.',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'Entries', 'ChargingProfiles')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '0',
    description:
      'Entries(ChargingProfiles) is the amount of Charging profiles currently installed on the Charging Station',
    instance: 'ChargingProfiles',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Entries',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'ExternalControlSignalsEnabled')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'Indicates whether a Charging Station should respond to external control signals that influence charging.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ExternalControlSignalsEnabled',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'LimitChangeSignificance')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.decimal,
    defaultValue: '1.0',
    description:
      'If at the Charging Station side a change in the limit in a ChargingProfile is lower than this percentage, the Charging Station MAY skip sending a NotifyChargingLimitRequest or a TransactionEventRequest message to the CSMS.',
    max: 100.0,
    min: 0.0,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.PERCENT,
    variable: 'LimitChangeSignificance',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'NotifyChargingLimitWithSchedules')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'Indicates if the Charging Station should include the externally set charging limit/schedule in the message when it sends a NotifyChargingLimitRequest message.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'NotifyChargingLimitWithSchedules',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'PeriodsPerSchedule')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '24',
    description: 'Maximum number of periods that may be defined per ChargingSchedule.',
    min: 1,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'PeriodsPerSchedule',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'Phases3to1')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'If defined and true, this Charging Station supports switching from 3 to 1 phase during a transaction',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Phases3to1',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'ProfileStackLevel')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: '10',
    description:
      'Maximum acceptable value for stackLevel in a ChargingProfile. Since the lowest stackLevel is 0, this means that if SmartChargingCtrlr.ProfileStackLevel = 1, there can be at most 2 valid charging profiles per Charging Profile Purpose per EVSE.',
    min: 0,
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'ProfileStackLevel',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, 'RateUnit')]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: `${OCPP20ChargingRateUnitEnumType.A},${OCPP20ChargingRateUnitEnumType.W}`,
    description: `A list of supported quantities for use in a ChargingSchedule. Allowed values: '${OCPP20ChargingRateUnitEnumType.A}' and '${OCPP20ChargingRateUnitEnumType.W}'`,
    enumeration: [OCPP20ChargingRateUnitEnumType.A, OCPP20ChargingRateUnitEnumType.W],
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'RateUnit',
  },
  [buildRegistryKey(OCPP20ComponentName.SmartChargingCtrlr, OCPP20RequiredVariableName.Enabled)]: {
    component: OCPP20ComponentName.SmartChargingCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Whether smart charging is enabled.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },

  // TariffCostCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.TariffCostCtrlr, 'Available', 'Cost')]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Instance Cost: Whether costs are supported.',
    instance: 'Cost',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.TariffCostCtrlr, 'Available', 'Tariff')]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Instance Tariff: Whether tariffs are supported.',
    instance: 'Tariff',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Available',
  },
  [buildRegistryKey(OCPP20ComponentName.TariffCostCtrlr, 'Currency')]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.string,
    defaultValue: 'EUR',
    description: 'Currency used by this Charging Station in a ISO 4217 formatted currency code.',
    maxLength: 3,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'Currency',
  },
  [buildRegistryKey(OCPP20ComponentName.TariffCostCtrlr, 'TariffFallbackMessage')]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.string,
    defaultValue: 'Standard charging rate applies',
    description:
      'Message (and/or tariff information) to be shown to an EV Driver when there is no driver specific tariff information available.',
    maxLength: 512,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'TariffFallbackMessage',
  },
  [buildRegistryKey(OCPP20ComponentName.TariffCostCtrlr, 'TotalCostFallbackMessage')]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.string,
    defaultValue: 'Cost information not available',
    description:
      'Message to be shown to an EV Driver when the Charging Station cannot retrieve the cost for a transaction at the end of the transaction.',
    maxLength: 512,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'TotalCostFallbackMessage',
  },
  [buildRegistryKey(
    OCPP20ComponentName.TariffCostCtrlr,
    OCPP20RequiredVariableName.Enabled,
    'Cost'
  )]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Instance Cost: Whether costs are enabled.',
    instance: 'Cost',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },
  [buildRegistryKey(
    OCPP20ComponentName.TariffCostCtrlr,
    OCPP20RequiredVariableName.Enabled,
    'Tariff'
  )]: {
    component: OCPP20ComponentName.TariffCostCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description: 'Instance Tariff: Whether tariffs are enabled.',
    instance: 'Tariff',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.Enabled,
  },

  // TxCtrlr Component
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, 'ChargingTime')]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.decimal,
    description: 'Time from earliest to latest substantive energy transfer',
    mutability: MutabilityEnumType.ReadOnly,
    persistence: PersistenceEnumType.Volatile,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: 'ChargingTime',
  },
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, 'TxBeforeAcceptedEnabled')]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'false',
    description:
      'Allow charging before having received a BootNotificationResponse with RegistrationStatus: Accepted.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: 'TxBeforeAcceptedEnabled',
  },
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, OCPP20OptionalVariableName.MaxEnergyOnInvalidId)]:
    {
      component: OCPP20ComponentName.TxCtrlr,
      dataType: DataEnumType.integer,
      description:
        'Maximum amount of energy in Wh delivered when an identifier is deauthorized by the CSMS after start of a transaction.',
      min: 0,
      mutability: MutabilityEnumType.ReadWrite,
      persistence: PersistenceEnumType.Persistent,
      supportedAttributes: [AttributeEnumType.Actual],
      unit: OCPP20UnitEnumType.WATT_HOUR,
      variable: OCPP20OptionalVariableName.MaxEnergyOnInvalidId,
    },
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, OCPP20RequiredVariableName.EVConnectionTimeOut)]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.integer,
    defaultValue: Constants.DEFAULT_EV_CONNECTION_TIMEOUT_SECONDS.toString(),
    description: 'Timeout for EV to establish connection.',
    max: 3600,
    maxLength: 10,
    min: 1,
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    positive: true,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    unit: OCPP20UnitEnumType.SECONDS,
    variable: OCPP20RequiredVariableName.EVConnectionTimeOut,
  },
  [buildRegistryKey(
    OCPP20ComponentName.TxCtrlr,
    OCPP20RequiredVariableName.StopTxOnEVSideDisconnect
  )]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Deauthorize transaction when cable unplugged at EV.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.StopTxOnEVSideDisconnect,
  },
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, OCPP20RequiredVariableName.StopTxOnInvalidId)]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.boolean,
    defaultValue: 'true',
    description: 'Deauthorize transaction on invalid id token status.',
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.StopTxOnInvalidId,
  },
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, OCPP20RequiredVariableName.TxStartPoint)]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: 'Authorized,EVConnected',
    description: 'Trigger conditions for starting a transaction.',
    enumeration: [
      'Authorized',
      'EVConnected',
      'PowerPathClosed',
      'EnergyTransfer',
      'ParkingBayOccupied',
      'DataSigned',
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TxStartPoint,
  },
  [buildRegistryKey(OCPP20ComponentName.TxCtrlr, OCPP20RequiredVariableName.TxStopPoint)]: {
    component: OCPP20ComponentName.TxCtrlr,
    dataType: DataEnumType.MemberList,
    defaultValue: 'EVConnected,PowerPathClosed',
    description: 'Trigger conditions for ending a transaction.',
    enumeration: [
      'Authorized',
      'EVConnected',
      'PowerPathClosed',
      'EnergyTransfer',
      'ParkingBayOccupied',
    ],
    mutability: MutabilityEnumType.ReadWrite,
    persistence: PersistenceEnumType.Persistent,
    required: true,
    supportedAttributes: [AttributeEnumType.Actual],
    variable: OCPP20RequiredVariableName.TxStopPoint,
  },
}

/**
 * Build composite lookup key (lower-cased) including optional instance.
 * Format: `component[.instance].variable` all lower case.
 * @param component - Component name.
 * @param instance - Optional instance qualifier.
 * @param variable - Variable name.
 * @returns Lower-case composite key for lookup.
 */
export function buildCaseInsensitiveCompositeKey (
  component: OCPP20ComponentName | string,
  instance: string | undefined,
  variable: string
): string {
  return `${component.toLowerCase()}${instance ? '.' + instance : ''}.${variable.toLowerCase()}`
}

// Lowercase fallback registry (composite key) for case-insensitive lookups.
const VARIABLE_REGISTRY_LOOKUP_CI: Record<string, VariableMetadata> = Object.values(
  VARIABLE_REGISTRY
).reduce<Record<string, VariableMetadata>>((acc, vm) => {
  acc[buildCaseInsensitiveCompositeKey(vm.component, vm.instance, vm.variable)] = vm
  return acc
}, {})

/**
 * Outcome of a variable value validation: `ok` plus optional failure `info` and `reason`.
 */
interface VariableValidationResult {
  info?: string
  ok: boolean
  reason?: ReasonCodeEnumType
}

/**
 * Apply optional metadata post-processing to a resolved variable value.
 * @param chargingStation - Charging station context.
 * @param variableMetadata - Variable metadata entry.
 * @param value - Resolved raw value.
 * @returns Post-processed value (or original when no postProcess defined).
 */
export function applyPostProcess (
  chargingStation: ChargingStation,
  variableMetadata: VariableMetadata,
  value: string
): string {
  if (variableMetadata.postProcess) {
    return variableMetadata.postProcess(value, { chargingStation })
  }
  return value
}

/**
 * Enforce reporting/value size limit on a string.
 * @param value - Incoming value string.
 * @param sizeLimitRaw - Raw size limit value (string form).
 * @returns Possibly truncated value respecting size limit.
 */
export function enforceReportingValueSize (value: string, sizeLimitRaw: string): string {
  const sizeLimit = convertToIntOrNaN(sizeLimitRaw)
  if (!Number.isNaN(sizeLimit) && sizeLimit > 0 && value.length > sizeLimit) {
    return value.slice(0, sizeLimit)
  }
  return value
}

/**
 * Retrieve variable metadata with case-insensitive fallback.
 * @param component - Component name.
 * @param variable - Variable name.
 * @param instance - Optional instance qualifier.
 * @returns Matching variable metadata or undefined.
 */
export function getVariableMetadata (
  component: string,
  variable: string,
  instance?: string
): undefined | VariableMetadata {
  const withInstanceKey = buildRegistryKey(component, variable, instance)
  if (has(withInstanceKey, VARIABLE_REGISTRY)) {
    return VARIABLE_REGISTRY[withInstanceKey]
  }
  const withoutInstanceKey = buildRegistryKey(component, variable)
  if (has(withoutInstanceKey, VARIABLE_REGISTRY)) {
    return VARIABLE_REGISTRY[withoutInstanceKey]
  }
  const lcWithKey = buildCaseInsensitiveCompositeKey(component, instance, variable)
  if (has(lcWithKey, VARIABLE_REGISTRY_LOOKUP_CI)) {
    return VARIABLE_REGISTRY_LOOKUP_CI[lcWithKey]
  }
  return VARIABLE_REGISTRY_LOOKUP_CI[
    buildCaseInsensitiveCompositeKey(component, undefined, variable)
  ]
}

/**
 * Check if variable metadata is persistent.
 * @param variableMetadata - Variable metadata entry.
 * @returns `true` when persistence is Persistent.
 */
export function isPersistent (variableMetadata: VariableMetadata): boolean {
  return variableMetadata.persistence === PersistenceEnumType.Persistent
}

/**
 * Check if variable metadata is read-only.
 * @param variableMetadata - Variable metadata entry.
 * @returns `true` when mutability is ReadOnly.
 */
export function isReadOnly (variableMetadata: VariableMetadata): boolean {
  return variableMetadata.mutability === MutabilityEnumType.ReadOnly
}

/**
 * Check if variable metadata is volatile.
 * @param variableMetadata - Variable metadata entry.
 * @returns `true` when persistence is Volatile.
 */
export function isVolatile (variableMetadata: VariableMetadata): boolean {
  return variableMetadata.persistence === PersistenceEnumType.Volatile
}

/**
 * Check if variable metadata is write-only.
 * @param variableMetadata - Variable metadata entry.
 * @returns `true` when mutability is WriteOnly.
 */
export function isWriteOnly (variableMetadata: VariableMetadata): boolean {
  return variableMetadata.mutability === MutabilityEnumType.WriteOnly
}

/**
 * Resolve variable value using dynamicValueResolver if present else defaultValue.
 * @param chargingStation - Charging station context.
 * @param variableMetadata - Variable metadata entry.
 * @returns Resolved value string (empty when no default).
 */
export function resolveValue (
  chargingStation: ChargingStation,
  variableMetadata: VariableMetadata
): string {
  if (variableMetadata.dynamicValueResolver) {
    return variableMetadata.dynamicValueResolver({ chargingStation })
  }
  return variableMetadata.defaultValue ?? ''
}

/**
 * Validate raw value against variable metadata constraints.
 * Performs length, datatype specific and enumeration checks.
 * @param variableMetadata - Variable metadata entry.
 * @param rawValue - Raw value string to validate.
 * @returns Validation result with ok flag and optional reason/info.
 */
export function validateValue (
  variableMetadata: VariableMetadata,
  rawValue: string
): VariableValidationResult {
  if (variableMetadata.maxLength != null && rawValue.length > variableMetadata.maxLength) {
    return invalidValueResult(
      `Value exceeds maximum length (${variableMetadata.maxLength.toString()})`,
      ReasonCodeEnumType.InvalidValue
    )
  }
  const dataTypeResult = validateDataType(rawValue, variableMetadata)
  if (dataTypeResult) {
    return dataTypeResult
  }
  const enumerationResult = validateEnumerationMembership(rawValue, variableMetadata)
  if (enumerationResult) {
    return enumerationResult
  }
  return { ok: true }
}

/**
 * Build a failed validation result.
 * @param info - Failure description.
 * @param reason - OCPP reason code.
 * @returns Failed validation result.
 */
function invalidValueResult (info: string, reason: ReasonCodeEnumType): VariableValidationResult {
  return { info, ok: false, reason }
}

/**
 * Validate a boolean value literal.
 * @param rawValue - Raw value string to validate.
 * @returns Failure result, or `undefined` when valid.
 */
function validateBooleanValue (rawValue: string): undefined | VariableValidationResult {
  const normalizedValue = rawValue.toLowerCase()
  if (normalizedValue !== 'true' && normalizedValue !== 'false') {
    return invalidValueResult('Boolean must be "true" or "false"', ReasonCodeEnumType.InvalidValue)
  }
  return undefined
}

/**
 * Validate value against the datatype specific constraints.
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateDataType (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  switch (variableMetadata.dataType) {
    case DataEnumType.boolean:
      return validateBooleanValue(rawValue)
    case DataEnumType.dateTime:
      return validateDateTimeValue(rawValue)
    case DataEnumType.decimal:
      return validateDecimalValue(rawValue, variableMetadata)
    case DataEnumType.integer:
      return validateIntegerValue(rawValue, variableMetadata)
    case DataEnumType.MemberList:
    case DataEnumType.SequenceList:
      return validateListValue(rawValue, variableMetadata)
    case DataEnumType.string:
      return validateStringValue(rawValue, variableMetadata)
    default:
      return undefined
  }
}

/**
 * Validate a dateTime value.
 * @param rawValue - Raw value string to validate.
 * @returns Failure result, or `undefined` when valid.
 */
function validateDateTimeValue (rawValue: string): undefined | VariableValidationResult {
  if (Number.isNaN(Date.parse(rawValue))) {
    return invalidValueResult('Invalid dateTime format', ReasonCodeEnumType.InvalidValue)
  }
  return undefined
}

/**
 * Validate a decimal value: format, sign and bounds.
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateDecimalValue (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  if (!DECIMAL_PATTERN.test(rawValue)) {
    return invalidValueResult('Invalid decimal format', ReasonCodeEnumType.InvalidValue)
  }
  const num = convertToFloat(rawValue)
  if (variableMetadata.positive && num <= 0) {
    return invalidValueResult('Positive decimal > 0 required', ReasonCodeEnumType.ValuePositiveOnly)
  }
  if (!variableMetadata.positive && !variableMetadata.allowZero && num === 0) {
    return invalidValueResult('Zero value not allowed', ReasonCodeEnumType.ValueZeroNotAllowed)
  }
  return validateNumericBounds(num, variableMetadata, 'Decimal')
}

/**
 * Validate centralized enumeration membership for scalar (non-list) types including string.
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateEnumerationMembership (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  if (
    variableMetadata.enumeration?.length &&
    variableMetadata.dataType !== DataEnumType.MemberList &&
    variableMetadata.dataType !== DataEnumType.SequenceList &&
    !variableMetadata.enumeration.includes(rawValue)
  ) {
    return invalidValueResult('Value not in enumeration', ReasonCodeEnumType.InvalidValue)
  }
  return undefined
}

/**
 * Validate URL using generic parsing (any scheme accepted).
 * @param value - Raw URL string.
 * @returns Validation result with ok flag and optional reason/info.
 */
function validateGenericUrl (value: string): {
  info?: string
  ok: boolean
  reason?: ReasonCodeEnumType
} {
  if (!URL.canParse(value)) {
    return { info: 'Invalid URL format', ok: false, reason: ReasonCodeEnumType.InvalidURL }
  }
  return { ok: true }
}

/**
 * Validate integer textual format (digits, decimals and zero policy).
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateIntegerFormat (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  if (
    variableMetadata.allowZero &&
    !variableMetadata.positive &&
    DECIMAL_ONLY_PATTERN.test(rawValue)
  ) {
    return invalidValueResult('Integer >= 0 required', ReasonCodeEnumType.ValueZeroNotAllowed)
  }
  if (!SIGNED_INTEGER_PATTERN.test(rawValue)) {
    if (DECIMAL_ONLY_PATTERN.test(rawValue)) {
      return {
        info: variableMetadata.positive
          ? 'Positive integer > 0 required (no decimals)'
          : 'Integer must not be decimal',
        ok: false,
        reason:
          variableMetadata.allowZero && !variableMetadata.positive
            ? ReasonCodeEnumType.ValueZeroNotAllowed
            : ReasonCodeEnumType.InvalidValue,
      }
    }
    return invalidValueResult(
      'Non-empty digits only string required',
      ReasonCodeEnumType.InvalidValue
    )
  }
  return undefined
}

/**
 * Validate integer numeric bounds (sign policy and min/max).
 * @param num - Converted integer value.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateIntegerRange (
  num: number,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  if (variableMetadata.allowZero && !variableMetadata.positive && num < 0) {
    return invalidValueResult('Integer >= 0 required', ReasonCodeEnumType.ValueZeroNotAllowed)
  }
  if (variableMetadata.positive && num <= 0) {
    return invalidValueResult('Positive integer > 0 required', ReasonCodeEnumType.ValuePositiveOnly)
  }
  const boundsResult = validateNumericBounds(num, variableMetadata, 'Integer')
  if (boundsResult) {
    return boundsResult
  }
  if (!variableMetadata.positive && !variableMetadata.allowZero && num === 0) {
    return invalidValueResult('Zero value not allowed', ReasonCodeEnumType.ValueZeroNotAllowed)
  }
  return undefined
}

/**
 * Validate an integer value: format then numeric bounds.
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateIntegerValue (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  const formatResult = validateIntegerFormat(rawValue, variableMetadata)
  if (formatResult) {
    return formatResult
  }
  return validateIntegerRange(convertToInt(rawValue), variableMetadata)
}

/**
 * Validate list members against the enumeration.
 * @param tokens - Trimmed list member tokens.
 * @param enumeration - Allowed enumeration values.
 * @returns Failure result, or `undefined` when valid.
 */
function validateListEnumeration (
  tokens: string[],
  enumeration: string[]
): undefined | VariableValidationResult {
  for (const t of tokens) {
    if (!enumeration.includes(t)) {
      return invalidValueResult('Member not in enumeration', ReasonCodeEnumType.InvalidValue)
    }
  }
  return undefined
}

/**
 * Validate a list value: non-empty, comma placement, members and enumeration.
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateListValue (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  if (isEmpty(rawValue)) {
    return invalidValueResult('List cannot be empty', ReasonCodeEnumType.InvalidValue)
  }
  if (rawValue.startsWith(',') || rawValue.endsWith(',')) {
    return invalidValueResult('No leading/trailing comma', ReasonCodeEnumType.InvalidValue)
  }
  const tokens = rawValue.split(',').map(t => t.trim())
  if (tokens.some(t => isEmpty(t))) {
    return invalidValueResult('Empty list member', ReasonCodeEnumType.InvalidValue)
  }
  const seen = new Set<string>()
  for (const t of tokens) {
    if (seen.has(t)) {
      return invalidValueResult('Duplicate list member', ReasonCodeEnumType.InvalidValue)
    }
    seen.add(t)
  }
  if (variableMetadata.enumeration?.length) {
    return validateListEnumeration(tokens, variableMetadata.enumeration)
  }
  return undefined
}

/**
 * Validate numeric min/max bounds.
 * @param num - Converted numeric value.
 * @param variableMetadata - Variable metadata entry.
 * @param label - Datatype label used in failure messages.
 * @returns Failure result, or `undefined` when valid.
 */
function validateNumericBounds (
  num: number,
  variableMetadata: VariableMetadata,
  label: string
): undefined | VariableValidationResult {
  if (variableMetadata.min != null && num < variableMetadata.min) {
    return invalidValueResult(
      `${label} value below minimum (${variableMetadata.min.toString()})`,
      ReasonCodeEnumType.ValueTooLow
    )
  }
  if (variableMetadata.max != null && num > variableMetadata.max) {
    return invalidValueResult(
      `${label} value above maximum (${variableMetadata.max.toString()})`,
      ReasonCodeEnumType.ValueTooHigh
    )
  }
  return undefined
}

/**
 * Validate a string value: URL scheme constraints when configured.
 * @param rawValue - Raw value string to validate.
 * @param variableMetadata - Variable metadata entry.
 * @returns Failure result, or `undefined` when valid.
 */
function validateStringValue (
  rawValue: string,
  variableMetadata: VariableMetadata
): undefined | VariableValidationResult {
  if (variableMetadata.urlSchemes?.length) {
    const schemeValidation = validateUrlScheme(rawValue, variableMetadata.urlSchemes)
    if (!schemeValidation.ok) {
      return schemeValidation
    }
  } else if (variableMetadata.isUrl) {
    const generic = validateGenericUrl(rawValue)
    if (!generic.ok) {
      return generic
    }
  }
  return undefined
}

/**
 * Validate URL scheme against an allowed list after generic format check.
 * @param value - Raw URL string.
 * @param allowedSchemes - Allowed protocol schemes (with trailing colon).
 * @returns Validation result with ok flag and optional reason/info.
 */
function validateUrlScheme (
  value: string,
  allowedSchemes: string[]
): { info?: string; ok: boolean; reason?: ReasonCodeEnumType } {
  const generic = validateGenericUrl(value)
  if (!generic.ok) {
    return generic
  }
  const url = new URL(value)
  if (!allowedSchemes.includes(url.protocol)) {
    return { info: 'Unsupported URL scheme', ok: false, reason: ReasonCodeEnumType.InvalidURL }
  }
  return { ok: true }
}
