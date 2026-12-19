import Foundation
import PDFKit

// Accept only the two bounded page ranges used by the local readers.
let args = CommandLine.arguments
guard [7,9].contains(args.count), args[1] == "-f", args[2] == "1",
      args[3] == "-l", let limit = Int(args[4]), [40,50].contains(limit),
      args.last == "-" else { exit(2) }
let path = args[args.count - 2]
let document = path == "-" ? PDFDocument(data: FileHandle.standardInput.readDataToEndOfFile()) :
    PDFDocument(url: URL(fileURLWithPath: path))
guard let pdf = document, !pdf.isLocked else { exit(3) }
for n in 0..<min(limit,pdf.pageCount) {
    print(pdf.page(at:n)?.string ?? "")
}
