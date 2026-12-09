import { z, type ZodError } from 'zod'

// Direct path: the `utils/index.js` barrel re-exports ConfigurationSchema.ts which uses Zod enums, causing a TDZ cycle.
import { SupervisionUrlSchema } from '../utils/ConfigurationSchema.js'
import { Constants } from '../utils/Constants.js'
import { convertToIntOrNaN, isNotEmptyString } from '../utils/Utils.js'
import { isSupportedSupervisionUrl, resolveOcppParameterKey } from './ConfigurationKeyUtils.js'
import { CURRENT_SCHEMA_VERSION } from './TemplateMigrations.js'

// ---------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------

/**
 * SignedMeterValue — OCPP signed meter value envelope.
 * `.catchall(z.unknown())` preserves forward-compatibility for
 * vendor-specific extensions.
 */
const SignedMeterValueSchema = z
  .object({
    encodingMethod: z.string().optional(),
    publicKey: z.string().optional(),
    signedMeterData: z.string().optional(),
    signingMethod: z.string().optional(),
  })
  .catchall(z.unknown())

/**
 * UnitOfMeasure — OCPP 2.0.1 unit-of-measure descriptor.
 */
const UnitOfMeasureSchema = z
  .object({
    multiplier: z.number().int().optional(),
    unit: z.string().optional(),
  })
  .catchall(z.unknown())

/**
 * SampledValueTemplate — MeterValues entries in connectors.
 * Accepts both string and number for `value` and normalizes to string,
 * covering the type mismatch in templates like `evlink` (`"value": 0`). // cspell:ignore evlink
 */
const SampledValueTemplateSchema = z.looseObject({
  context: z.string().optional(),
  fluctuationPercent: z.number().optional(),
  format: z.string().optional(),
  location: z.string().optional(),
  measurand: z.string().optional(),
  minimumValue: z.number().optional(),
  phase: z.string().optional(),
  signedMeterValue: SignedMeterValueSchema.optional(),
  unit: z.string().optional(),
  unitOfMeasure: UnitOfMeasureSchema.optional(),
  value: z.union([z.string(), z.number()]).pipe(z.coerce.string()).optional(),
})

/**
 * WsOptions — `ws.ClientOptions & ClientRequestArgs` intersection.
 * The full surface is large (~60 fields) and external; the schema types the
 * commonly used fields and preserves the rest via `.catchall(z.unknown())`.
 */
const WsOptionsSchema = z
  .object({
    handshakeTimeout: z.number().optional(),
    // Node's OutgoingHttpHeader at runtime accepts string | number | string[],
    // broader than the strict ws.ClientOptions intersection. Field-names must
    // be non-empty per RFC 9110 §5.1.
    headers: z
      .record(z.string().min(1), z.union([z.string(), z.number(), z.array(z.string())]))
      .optional(),
    maxPayload: z.number().optional(),
    perMessageDeflate: z.union([z.boolean(), z.record(z.string(), z.unknown())]).optional(),
    protocolVersion: z.number().optional(),
    rejectUnauthorized: z.boolean().optional(),
    skipUTF8Validation: z.boolean().optional(),
  })
  .catchall(z.unknown())

/**
 * ConnectorStatus — individual connector configuration within a template.
 * Uses looseObject to tolerate runtime-only fields added by the simulator.
 */
const ConnectorStatusSchema = z.looseObject({
  bootStatus: z.string().optional(),
  maximumPower: z.number().optional(),
  MeterValues: z.array(SampledValueTemplateSchema).optional(),
})

/**
 * EvseTemplate — EVSE entry containing its connectors.
 */
const EvseTemplateSchema = z.looseObject({
  Connectors: z.record(z.string().regex(/^\d+$/), ConnectorStatusSchema),
  MeterValues: z.array(SampledValueTemplateSchema).optional(),
})

/**
 * ConfigurationKey — OCPP configuration key entry.
 * `key` is z.string() (open set: vendor-specific and OCPP 2.0.1 namespaced keys are valid).
 */
const ConfigurationKeySchema = z.looseObject({
  key: z.string(),
  readonly: z.boolean(),
  reboot: z.boolean().optional(),
  value: z.string().optional(),
  visible: z.boolean().optional(),
})

/**
 * ChargingStationOcppConfiguration — the Configuration section.
 */
const OcppConfigurationSchema = z.looseObject({
  configurationKey: z.array(ConfigurationKeySchema).optional(),
})

/**
 * AutomaticTransactionGeneratorConfiguration — ATG section.
 * `stopAbsoluteDuration` is typed as required in the interface but absent from all templates,
 * so it is optional in the schema (templates omit it; the runtime provides the default).
 */
const AutomaticTransactionGeneratorSchema = z.looseObject({
  enable: z.boolean(),
  idTagDistribution: z.string().optional(),
  maxDelayBetweenTwoTransactions: z.number(),
  maxDuration: z.number(),
  minDelayBetweenTwoTransactions: z.number(),
  minDuration: z.number(),
  probabilityOfStart: z.number(),
  requireAuthorize: z.boolean().optional(),
  stopAbsoluteDuration: z.boolean().optional(),
  stopAfterHours: z.number(),
})

/**
 * FirmwareUpgrade sub-schema.
 */
const FirmwareUpgradeSchema = z.looseObject({
  failureStatus: z.string().optional(),
  reset: z.boolean().optional(),
  versionUpgrade: z
    .looseObject({
      patternGroup: z.number().optional(),
      step: z.number().optional(),
    })
    .optional(),
})

/**
 * CommandsSupport sub-schema.
 */
const CommandsSupportSchema = z.looseObject({
  incomingCommands: z.record(z.string(), z.boolean()),
  outgoingCommands: z.record(z.string(), z.boolean()).optional(),
})

// ---------------------------------------------------------------
// Connectors vs Evses topology variants
// ---------------------------------------------------------------

const ConnectorsVariant = z.looseObject({
  Connectors: z.record(z.string().regex(/^\d+$/), ConnectorStatusSchema),
})

const EvsesVariant = z.looseObject({
  Evses: z.record(z.string().regex(/^\d+$/), EvseTemplateSchema),
})

// ---------------------------------------------------------------
// Main template schema (loose — tolerates unknown keys)
// ---------------------------------------------------------------

const BaseTemplateSchema = z.looseObject({
  $schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
  amperageLimitationOcppKey: z.string().optional(),
  amperageLimitationUnit: z.string().optional(),
  AutomaticTransactionGenerator: AutomaticTransactionGeneratorSchema.optional(),
  automaticTransactionGeneratorPersistentConfiguration: z.boolean().optional(),
  autoReconnectMaxRetries: z.number().optional(),
  autoRegister: z.boolean().optional(),
  autoStart: z.boolean().optional(),
  baseName: z.string().min(1),
  beginEndMeterValues: z.boolean().optional(),
  chargeBoxSerialNumberPrefix: z.string().optional(),
  chargePointModel: z.string().min(1),
  chargePointSerialNumberPrefix: z.string().optional(),
  chargePointVendor: z.string().min(1),
  coherentMeterValues: z.boolean().optional(),
  commandsSupport: CommandsSupportSchema.optional(),
  Configuration: OcppConfigurationSchema.optional(),
  Connectors: z.record(z.string().regex(/^\d+$/), ConnectorStatusSchema).optional(),
  conversionEfficiency: z.number().positive().max(1).optional(),
  currentOutType: z.string().optional(),
  customValueLimitationMeterValues: z.boolean().optional(),
  enableStatistics: z.boolean().optional(),
  evProfilesFile: z.string().optional(),
  Evses: z.record(z.string().regex(/^\d+$/), EvseTemplateSchema).optional(),
  firmwareUpgrade: FirmwareUpgradeSchema.optional(),
  firmwareVersion: z.string().optional(),
  firmwareVersionPattern: z.string().optional(),
  fixedName: z.boolean().optional(),
  forceTransactionOnInvalidIdToken: z.boolean().optional(),
  iccid: z.string().optional(),
  idTagsFile: z.string().optional(),
  imsi: z.string().optional(),
  mainVoltageMeterValues: z.boolean().optional(),
  messageTriggerSupport: z.record(z.string(), z.boolean()).optional(),
  meteringPerTransaction: z.boolean().optional(),
  meterSerialNumberPrefix: z.string().optional(),
  meterType: z.string().optional(),
  nameSuffix: z.string().optional(),
  numberOfConnectors: z.union([z.number(), z.array(z.number())]).optional(),
  numberOfPhases: z.number().optional(),
  ocppPersistentConfiguration: z.boolean().optional(),
  ocppProtocol: z.string().optional(),
  ocppStrictCompliance: z.boolean().optional(),
  ocppVersion: z.string().optional(),
  outOfOrderEndMeterValues: z.boolean().optional(),
  phaseLineToLineVoltageMeterValues: z.boolean().optional(),
  postTransactionDelay: z.number().optional(),
  power: z.union([z.number(), z.array(z.number())]).optional(),
  powerSharedByConnectors: z.boolean().optional(),
  powerUnit: z.string().optional(),
  randomConnectors: z.boolean().optional(),
  randomSeed: z.number().int().optional(),
  reconnectExponentialDelay: z.boolean().optional(),
  registrationMaxRetries: z.number().optional(),
  remoteAuthorization: z.boolean().optional(),
  resetTime: z.number().optional(),
  stationInfoPersistentConfiguration: z.boolean().optional(),
  stopTransactionsOnStopped: z.boolean().optional(),
  supervisionPassword: z.string().optional(),
  supervisionUrlOcppConfiguration: z.boolean().optional(),
  supervisionUrlOcppKey: z.string().optional(),
  // Shared supervision endpoint policy: a value the transport cannot dial
  // is rejected at template load instead of at connection time.
  supervisionUrls: z.union([SupervisionUrlSchema, z.array(SupervisionUrlSchema)]).optional(),
  supervisionUser: z.string().optional(),
  templateHash: z.string().optional(),
  transactionDataMeterValues: z.boolean().optional(),
  useConnectorId0: z.boolean().optional(),
  voltageOut: z.number().optional(),
  wsOptions: WsOptionsSchema.optional(),
  x509Certificates: z.record(z.string(), z.string()).optional(),
})

const LEGACY_KEYS = [
  'authorizationFile',
  'mustAuthorizeAtRemoteStart',
  'payloadSchemaValidation',
  'supervisionUrl',
] as const

type Template = z.infer<typeof BaseTemplateSchema>

/**
 * Validates the connector ids of one EVSE: EVSE 0 allows only connector id
 * 0, EVSEs above 0 require connector ids starting at 1 (OCPP 2.0.1 part 1
 * §7.2).
 * @param evseKey - EVSE record key.
 * @param evseId - EVSE numeric identifier.
 * @param connectorIds - Connector ids configured on the EVSE.
 * @param ctx - Refinement context receiving validation issues.
 */
function validateEvseConnectorIds (
  evseKey: string,
  evseId: number,
  connectorIds: number[],
  ctx: z.core.$RefinementCtx<Template>
): void {
  if (evseId === 0) {
    for (const connectorId of connectorIds) {
      if (connectorId !== 0) {
        ctx.addIssue({
          code: 'custom',
          message: `EVSE 0 has invalid connector id ${connectorId.toString()}, only connector id 0 is allowed (OCPP 2.0.1 part 1 §7.2)`,
          path: ['Evses', evseKey, 'Connectors', connectorId.toString()],
        })
      }
    }
  } else if (evseId > 0) {
    for (const connectorId of connectorIds) {
      if (connectorId < 1) {
        ctx.addIssue({
          code: 'custom',
          message: `EVSE ${evseId.toString()} has invalid connector id ${connectorId.toString()}, connector ids must start at 1 (OCPP 2.0.1 part 1 §7.2)`,
          path: ['Evses', evseKey, 'Connectors', connectorId.toString()],
        })
      }
    }
  }
}

/**
 * Validates Evses topology (OCPP 2.0.1 part 1 §7.1 EVSE numbering): EVSE
 * keys must be non-negative integers and their connector ids must follow
 * the EVSE id rules (§7.2).
 * @param template - Template under validation.
 * @param ctx - Refinement context receiving validation issues.
 */
function validateEvseTopology (template: Template, ctx: z.core.$RefinementCtx<Template>): void {
  if (template.Evses != null) {
    for (const [evseKey, evse] of Object.entries(template.Evses)) {
      const evseId = convertToIntOrNaN(evseKey)
      if (!Number.isInteger(evseId) || evseId < 0) {
        ctx.addIssue({
          code: 'custom',
          message: `EVSE key '${evseKey}' is not a valid non-negative integer (OCPP 2.0.1 part 1 §7.1)`,
          path: ['Evses', evseKey],
        })
        continue
      }
      validateEvseConnectorIds(evseKey, evseId, Object.keys(evse.Connectors).map(Number), ctx)
    }
  }
}

/**
 * Flags deprecated top-level template keys: at the current schema version
 * they must be replaced by their v1 equivalents or removed to trigger the
 * automatic v0 migration.
 * @param template - Template under validation.
 * @param ctx - Refinement context receiving validation issues.
 */
function validateNoLegacyKeys (template: Template, ctx: z.core.$RefinementCtx<Template>): void {
  for (const legacyKey of LEGACY_KEYS) {
    if ((template as Record<string, unknown>)[legacyKey] !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `Deprecated template key '${legacyKey}' is not allowed at $schemaVersion ${CURRENT_SCHEMA_VERSION.toString()}. Remove '$schemaVersion' to trigger automatic v0 migration, or replace the key with its v1 equivalent`,
        path: [legacyKey],
      })
    }
  }
}

/**
 * The seeded value of the active supervision OCPP key is dialed as the
 * effective endpoint, so it must satisfy the shared supervision endpoint
 * policy at template load; empty values are ignored by the consumer.
 * The consumer merges the template with the station defaults before
 * activating the key, so an omitted key falls back to the default
 * connection key and the check resolves the same effective key.
 * @param template - Template under validation.
 * @param ctx - Refinement context receiving validation issues.
 */
function validateSupervisionUrlOcppKeyValue (
  template: Template,
  ctx: z.core.$RefinementCtx<Template>
): void {
  const rawSupervisionKey =
    template.supervisionUrlOcppKey ?? Constants.DEFAULT_STATION_INFO.supervisionUrlOcppKey
  if (template.supervisionUrlOcppConfiguration === true && isNotEmptyString(rawSupervisionKey)) {
    // The consumer resolves the key before matching configuration entries
    // (resolveOcppParameterKey), so the check must match the same way.
    const supervisionKey = resolveOcppParameterKey(template.ocppVersion, rawSupervisionKey)
    // The consumer dials the first matching entry of the effective
    // configuration (persisted station file when present, else this template;
    // later duplicates are ignored, and an empty first value falls back to
    // the configured supervision URL), so the template's first matching entry
    // is subject to the check.
    const configurationKeys = template.Configuration?.configurationKey ?? []
    const firstIndex = configurationKeys.findIndex(entry => entry.key === supervisionKey)
    const entry = firstIndex === -1 ? undefined : configurationKeys[firstIndex]
    // The OCPP key stores the value as sent, so the shared raw-value guard
    // applies before schema parsing; it matches the runtime write guards
    // (ChangeConfiguration, SetVariables).
    if (entry != null && isNotEmptyString(entry.value) && !isSupportedSupervisionUrl(entry.value)) {
      const result = SupervisionUrlSchema.safeParse(entry.value)
      if (result.success) {
        ctx.addIssue({
          code: 'custom',
          message: `Seeded value of OCPP key '${supervisionKey}' must not contain whitespace or control characters`,
          path: ['Configuration', 'configurationKey', firstIndex, 'value'],
        })
      } else {
        const error: ZodError = result.error
        for (const issue of error.issues) {
          ctx.addIssue({
            code: 'custom',
            message: `Seeded value of OCPP key '${supervisionKey}' ${issue.message}`,
            path: ['Configuration', 'configurationKey', firstIndex, 'value'],
          })
        }
      }
    }
  }
}

/**
 * Flags templates defining both topology variants: Connectors and Evses
 * are exclusive.
 * @param template - Template under validation.
 * @param ctx - Refinement context receiving validation issues.
 */
function validateTopologyExclusivity (
  template: Template,
  ctx: z.core.$RefinementCtx<Template>
): void {
  const hasConnectors = template.Connectors != null
  const hasEvses = template.Evses != null
  if (hasConnectors && hasEvses) {
    ctx.addIssue({
      code: 'custom',
      message: 'Template must define Connectors OR Evses, not both',
      path: ['Connectors'],
    })
  }
}

/**
 * TemplateSchema — validates that the template has valid structure and
 * defines either Connectors OR Evses (not both, not neither).
 */
export const TemplateSchema = BaseTemplateSchema.superRefine((template, ctx) => {
  validateNoLegacyKeys(template, ctx)
  validateSupervisionUrlOcppKeyValue(template, ctx)
  validateTopologyExclusivity(template, ctx)
  validateEvseTopology(template, ctx)
})

// ---------------------------------------------------------------
// Exported sub-schemas for reuse
// ---------------------------------------------------------------
export { ConnectorsVariant, EvsesVariant }
