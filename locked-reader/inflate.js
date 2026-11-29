// Decompresses a zlib stream (RFC 1950 and RFC 1951) for browsers without DecompressionStream.

const lengthBase = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const lengthExtraBits = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distanceBase = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097,
  6145, 8193, 12289, 16385, 24577,
];
const distanceExtraBits = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const codeLengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function corrupt() {
  return new Error('Invalid compressed data');
}

// A canonical Huffman code: how many codes have each length, and the symbols in code order.
function huffmanCode(lengths) {
  const counts = new Uint16Array(16);
  for (const length of lengths) {
    counts[length] += 1;
  }
  counts[0] = 0;
  const next = new Uint16Array(16);
  for (let bits = 1; bits < 16; bits += 1) {
    next[bits] = next[bits - 1] + counts[bits - 1];
  }
  const symbols = new Uint16Array(lengths.length);
  lengths.forEach((length, symbol) => {
    if (length) {
      symbols[next[length]] = symbol;
      next[length] += 1;
    }
  });
  return { counts, symbols };
}

const fixedLengths = new Uint8Array(288);
fixedLengths.fill(8, 0, 144);
fixedLengths.fill(9, 144, 256);
fixedLengths.fill(7, 256, 280);
fixedLengths.fill(8, 280, 288);
const fixedCodes = {
  lengths: huffmanCode(fixedLengths),
  distances: huffmanCode(new Uint8Array(30).fill(5)),
};

export function inflate(input) {
  let position = 2;
  let bitBuffer = 0;
  let bitCount = 0;
  let output = new Uint8Array(Math.max(1024, input.length * 4));
  let size = 0;

  if (
    input.length < 6 || (input[0] & 0x0f) !== 8 || (input[0] >> 4) > 7 ||
    ((input[0] << 8) | input[1]) % 31 !== 0 || (input[1] & 0x20) !== 0
  ) {
    throw corrupt();
  }

  function bits(count) {
    while (bitCount < count) {
      if (position >= input.length) {
        throw corrupt();
      }
      bitBuffer |= input[position] << bitCount;
      position += 1;
      bitCount += 8;
    }
    const value = bitBuffer & ((1 << count) - 1);
    bitBuffer >>>= count;
    bitCount -= count;
    return value;
  }

  function symbol({ counts, symbols }) {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let length = 1; length < 16; length += 1) {
      code |= bits(1);
      const count = counts[length];
      if (code - count < first) {
        return symbols[index + code - first];
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw corrupt();
  }

  function reserve(extra) {
    if (size + extra > output.length) {
      const larger = new Uint8Array(Math.max(output.length * 2, size + extra));
      larger.set(output.subarray(0, size));
      output = larger;
    }
  }

  function stored() {
    bitBuffer = 0;
    bitCount = 0;
    if (position + 4 > input.length) {
      throw corrupt();
    }
    const length = input[position] | (input[position + 1] << 8);
    const check = input[position + 2] | (input[position + 3] << 8);
    position += 4;
    if ((length ^ check) !== 0xffff || position + length > input.length) {
      throw corrupt();
    }
    reserve(length);
    output.set(input.subarray(position, position + length), size);
    size += length;
    position += length;
  }

  function dynamicCodes() {
    const literalCount = bits(5) + 257;
    const distanceCount = bits(5) + 1;
    const orderCount = bits(4) + 4;
    if (literalCount > 286 || distanceCount > 30) {
      throw corrupt();
    }
    const orderLengths = new Uint8Array(19);
    for (let index = 0; index < orderCount; index += 1) {
      orderLengths[codeLengthOrder[index]] = bits(3);
    }
    const orderCode = huffmanCode(orderLengths);
    const lengths = new Uint8Array(literalCount + distanceCount);
    let index = 0;
    while (index < lengths.length) {
      const value = symbol(orderCode);
      if (value < 16) {
        lengths[index] = value;
        index += 1;
        continue;
      }
      let repeated = 0;
      let times;
      if (value === 16) {
        if (index === 0) {
          throw corrupt();
        }
        repeated = lengths[index - 1];
        times = 3 + bits(2);
      } else {
        times = value === 17 ? 3 + bits(3) : 11 + bits(7);
      }
      if (index + times > lengths.length) {
        throw corrupt();
      }
      lengths.fill(repeated, index, index + times);
      index += times;
    }
    if (lengths[256] === 0) {
      throw corrupt();
    }
    return {
      lengths: huffmanCode(lengths.subarray(0, literalCount)),
      distances: huffmanCode(lengths.subarray(literalCount)),
    };
  }

  function compressed(codes) {
    while (true) {
      const value = symbol(codes.lengths);
      if (value < 256) {
        reserve(1);
        output[size] = value;
        size += 1;
        continue;
      }
      if (value === 256) {
        return;
      }
      if (value > 285) {
        throw corrupt();
      }
      const length = lengthBase[value - 257] + bits(lengthExtraBits[value - 257]);
      const distanceSymbol = symbol(codes.distances);
      if (distanceSymbol > 29) {
        throw corrupt();
      }
      const distance = distanceBase[distanceSymbol] + bits(distanceExtraBits[distanceSymbol]);
      if (distance > size) {
        throw corrupt();
      }
      reserve(length);
      // Copy byte by byte: the source may overlap the bytes being written.
      for (let copied = 0; copied < length; copied += 1) {
        output[size] = output[size - distance];
        size += 1;
      }
    }
  }

  let last = false;
  while (!last) {
    last = bits(1) === 1;
    const type = bits(2);
    if (type === 0) {
      stored();
    } else if (type === 1) {
      compressed(fixedCodes);
    } else if (type === 2) {
      compressed(dynamicCodes());
    } else {
      throw corrupt();
    }
  }

  // The stream ends with the Adler-32 checksum of the decompressed bytes.
  if (position + 4 > input.length) {
    throw corrupt();
  }
  let low = 1;
  let high = 0;
  for (let index = 0; index < size; index += 1) {
    low = (low + output[index]) % 65521;
    high = (high + low) % 65521;
  }
  const expected = ((input[position] << 24) | (input[position + 1] << 16) |
    (input[position + 2] << 8) | input[position + 3]) >>> 0;
  if ((((high << 16) | low) >>> 0) !== expected) {
    throw corrupt();
  }
  return output.subarray(0, size);
}
