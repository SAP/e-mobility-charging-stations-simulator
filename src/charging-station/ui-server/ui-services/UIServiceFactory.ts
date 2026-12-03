import type { AbstractUIServer } from '../AbstractUIServer.js'
import type { AbstractUIService } from './AbstractUIService.js'

import { BaseError } from '../../../exception/index.js'
import { ProtocolVersion } from '../../../types/index.js'
import { UIService001 } from './UIService001.js'

// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class UIServiceFactory {
  private constructor () {
    // This is intentional
  }

  public static getUIServiceImplementation (
    version: ProtocolVersion,
    uiServer: AbstractUIServer
  ): AbstractUIService {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (version !== ProtocolVersion['0.0.1']) {
      throw new BaseError('Unsupported ProtocolVersion')
    }
    return new UIService001(uiServer)
  }
}
