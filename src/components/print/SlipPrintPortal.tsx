import { createPortal } from 'react-dom'

/**
 * Print target for A5 order slips.
 *
 * The slips are portalled straight under <body>, outside #root, and while this
 * component is mounted the print stylesheet removes every other body child
 * with display:none. The old approach (visibility:hidden on #root) still made
 * Chromium restyle and lay out the entire app — sidebar, forms, dialogs — at
 * A5 width before printing, which is what made printing crawl on low-end PCs.
 * With display:none the print document is just the slip(s).
 *
 * On screen the slips stay laid out at their real 148×210mm size (invisible),
 * so OrderSlip's auto-fit measures exactly as before and prints identically.
 *
 * Each slip sits in a 206mm-tall page box: A5 (210mm) minus the 4mm bottom
 * @page margin. A 210mm box overflowed the printable area by 4mm, which pushed
 * a near-empty extra page after every slip in a batch print.
 */
export default function SlipPrintPortal({ children }: { children: React.ReactNode[] | React.ReactNode }) {
  const pages = Array.isArray(children) ? children : [children]
  return createPortal(
    <div className="slip-print-root">
      <style>{`
        .slip-print-root { position: fixed; top: 0; left: 0; width: 148mm; visibility: hidden; pointer-events: none; z-index: -1; }
        .slip-print-page { width: 148mm; height: 210mm; overflow: hidden; }
        @media print {
          @page { size: A5 portrait; margin: 0mm 0mm 4mm 0mm; }
          html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; height: auto !important; overflow: visible !important; }
          body > *:not(.slip-print-root) { display: none !important; }
          .slip-print-root { position: static !important; visibility: visible !important; z-index: auto !important; }
          .slip-print-page { height: 206mm !important; break-after: page; }
          .slip-print-page:last-child { break-after: auto; }
        }
      `}</style>
      {pages.map((page, i) => (
        <div key={(page as React.ReactElement)?.key ?? i} className="slip-print-page">{page}</div>
      ))}
    </div>,
    document.body,
  )
}
