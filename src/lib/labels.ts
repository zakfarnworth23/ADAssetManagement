import bwipjs from 'bwip-js/node';

/** The sizes and positions are in src/styles/labels.css, under the same names. */
export const formats = {
  l7160: { name: 'A4 sheet, 21 labels (Avery L7160)', perSheet: 21 },
  l7651: { name: 'A4 sheet, 65 labels (Avery L7651)', perSheet: 65 },
  r62x29: { name: 'Label printer, 62 × 29 mm (Brother DK-11209)', perSheet: 1 },
  r57x32: { name: 'Label printer, 57 × 32 mm (Dymo 11354)', perSheet: 1 },
};
export type Format = keyof typeof formats;

export const qrCode = (url: string) => bwipjs.toSVG({ bcid: 'qrcode', text: url, eclevel: 'M' } as never);
export const barcode = (tag: string) => bwipjs.toSVG({ bcid: 'code128', text: tag, height: 9 });
