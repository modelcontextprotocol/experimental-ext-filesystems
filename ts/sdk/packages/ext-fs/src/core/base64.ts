const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const BASE64_VALUES = new Int16Array(128).fill(-1)
for (let index = 0; index < BASE64_ALPHABET.length; index++) {
    BASE64_VALUES[BASE64_ALPHABET.charCodeAt(index)] = index
}

/** Base64-encodes bytes without relying on `Buffer`, `btoa`, or another host global. */
export function encodeBase64(bytes: Uint8Array): string {
    let encoded = ''
    for (let index = 0; index < bytes.length; index += 3) {
        const first = bytes[index] ?? 0
        const second = bytes[index + 1]
        const third = bytes[index + 2]
        encoded += BASE64_ALPHABET.charAt(first >> 2)
        encoded += BASE64_ALPHABET.charAt(((first & 0b11) << 4) | ((second ?? 0) >> 4))
        encoded += second === undefined ? '=' : BASE64_ALPHABET.charAt(((second & 0b1111) << 2) | ((third ?? 0) >> 6))
        encoded += third === undefined ? '=' : BASE64_ALPHABET.charAt(third & 0b111111)
    }
    return encoded
}

/** Base64-decodes standard base64 text without relying on `Buffer`, `atob`, or another host global. */
export function decodeBase64(text: string): Uint8Array {
    const decoded: number[] = []
    let bits = 0
    let value = 0
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index)
        if (code === 61) break
        const digit = code < 128 ? BASE64_VALUES[code]! : -1
        if (digit < 0) continue
        value = (value << 6) | digit
        bits += 6
        if (bits >= 8) {
            bits -= 8
            decoded.push((value >>> bits) & 0xff)
            value &= (1 << bits) - 1
        }
    }
    return Uint8Array.from(decoded)
}
