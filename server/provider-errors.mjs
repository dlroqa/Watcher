const messages=Object.freeze({unavailable:'Provider request failed',cancelled:'Provider request cancelled',unsupported:'Provider operation is not supported'});

// Never retain a provider response, URL or credential in a public error.
export class ProviderError extends Error{
  constructor(code){if(!Object.hasOwn(messages,code))throw new TypeError('Invalid provider error code');super(messages[code]);this.name='ProviderError';this.code=code;}
}
export function providerFailure(signal){return new ProviderError(signal?.aborted?'cancelled':'unavailable');}
export function providerErrorCode(error){return error instanceof ProviderError?`provider_${error.code}`:'provider_unavailable';}
