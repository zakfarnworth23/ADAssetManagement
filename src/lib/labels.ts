import bwipjs from 'bwip-js/node';

/** The sizes and positions are in src/styles/labels.css, under the same names. */
export const formats = {
  l7160: { name: 'A4 sheet, 21 labels (Avery L7160)', perSheet: 21 },
  l7651: { name: 'A4 sheet, 65 labels (Avery L7651)', perSheet: 65 },
  custom: { name: 'Brady or other label printer, my own size', perSheet: 1 },
  r62x29: { name: 'Label printer, 62 × 29 mm (Brother DK-11209)', perSheet: 1 },
  r57x32: { name: 'Label printer, 57 × 32 mm (Dymo 11354)', perSheet: 1 },
};
/** A size typed in for a label printer, in millimetres. */
export function labelSize(params: URLSearchParams) {
  const read = (name: string, fallback: number, max: number) => {
    const value = Number(params.get(name));
    return value >= 6 && value <= max ? Math.round(value * 10) / 10 : fallback;
  };
  return { width: read('width', 50.8, 210), height: read('height', 25.4, 297) };
}

export type Format = keyof typeof formats;

export const qrCode = (url: string) => bwipjs.toSVG({ bcid: 'qrcode', text: url, eclevel: 'M' } as never);
export const barcode = (tag: string) => bwipjs.toSVG({ bcid: 'code128', text: tag, height: 9 });
