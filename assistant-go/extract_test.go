package main

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"fmt"
	"strings"
	"testing"
)

func deflate(b []byte) []byte {
	var buf bytes.Buffer
	w := zlib.NewWriter(&buf)
	w.Write(b)
	w.Close()
	return buf.Bytes()
}

func makeDocx(t *testing.T, paras ...string) []byte {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	f, _ := zw.Create("word/document.xml")
	var sb strings.Builder
	sb.WriteString(`<?xml version="1.0"?><w:document xmlns:w="x"><w:body>`)
	for _, p := range paras {
		sb.WriteString(`<w:p><w:r><w:t>` + p + `</w:t></w:r><w:r><w:instrText>HYPERLINK skip</w:instrText></w:r></w:p>`)
	}
	sb.WriteString(`</w:body></w:document>`)
	f.Write([]byte(sb.String()))
	zw.Close()
	return buf.Bytes()
}

func TestExtractDocx(t *testing.T) {
	text, trunc, err := ExtractText(makeDocx(t, "Quarterly report", "Revenue grew 12% &amp; costs fell."))
	if err != nil || trunc {
		t.Fatal(err, trunc)
	}
	if text != "Quarterly report\nRevenue grew 12% & costs fell." {
		t.Fatalf("got %q", text)
	}
	long := strings.Repeat("word ", 6000)
	text, trunc, err = ExtractText(makeDocx(t, long))
	if err != nil || !trunc || len([]rune(text)) != maxExtractChars {
		t.Fatalf("truncate: %v %v %d", err, trunc, len([]rune(text)))
	}
}

// pdfBuilder writes a minimal valid-enough PDF from numbered objects.
func buildPDF(objs map[int]string, streams map[int][]byte) []byte {
	var b bytes.Buffer
	b.WriteString("%PDF-1.5\n")
	for n := 1; n <= len(objs); n++ {
		b.WriteString(fmt.Sprintf("%d 0 obj\n%s", n, objs[n]))
		if s, ok := streams[n]; ok {
			b.WriteString("\nstream\n")
			b.Write(s)
			b.WriteString("\nendstream")
		}
		b.WriteString("\nendobj\n")
	}
	b.WriteString("trailer\n<< /Root 1 0 R >>\n%%EOF")
	return b.Bytes()
}

func TestExtractPDFSimpleFont(t *testing.T) {
	content := deflate([]byte("BT /F1 12 Tf 72 700 Td (Hello \\(world\\)) Tj 0 -14 Td [(Second) -300 (line)] TJ ET\nBT 72 650 Td (Page one end) Tj ET"))
	page2 := deflate([]byte("BT /F1 12 Tf 72 700 Td (Second page) Tj ET"))
	pdf := buildPDF(map[int]string{
		1: "<< /Type /Catalog /Pages 2 0 R >>",
		2: "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 /Resources << /Font << /F1 5 0 R >> >> >>",
		3: "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
		4: fmt.Sprintf("<< /Filter /FlateDecode /Length %d >>", len(content)),
		5: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		6: "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>",
		7: fmt.Sprintf("<< /Filter /FlateDecode /Length %d >>", len(page2)),
	}, map[int][]byte{4: content, 7: page2})
	text, _, err := ExtractText(pdf)
	if err != nil {
		t.Fatal(err)
	}
	want := "Hello (world)\nSecond line\nPage one end\n\nSecond page"
	if text != want {
		t.Fatalf("got %q want %q", text, want)
	}
}

func TestExtractPDFToUnicodeAndObjStm(t *testing.T) {
	cmap := deflate([]byte("/CIDInit begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange\n" +
		"2 beginbfchar <0001> <0048> <0002> <0069> endbfchar\n1 beginbfrange <0003> <0005> <0041> endbfrange endcmap"))
	content := deflate([]byte("BT /F1 12 Tf 72 700 Td <0001 0002 0003 0004> Tj ET"))
	// Page, pages and font live inside an object stream (as in modern PDFs).
	inner := map[int]string{2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", 3: "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", 5: "<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>"}
	var hdr, body strings.Builder
	for _, n := range []int{2, 3, 5} {
		hdr.WriteString(fmt.Sprintf("%d %d ", n, body.Len()))
		body.WriteString(inner[n] + " ")
	}
	objstm := deflate([]byte(hdr.String() + body.String()))
	text, _, err := ExtractText(pdfWithGaps(map[int]string{
		1: "<< /Type /Catalog /Pages 2 0 R >>",
		4: fmt.Sprintf("<< /Filter /FlateDecode /Length %d >>", len(content)),
		6: fmt.Sprintf("<< /Filter /FlateDecode /Length %d >>", len(cmap)),
		7: fmt.Sprintf("<< /Type /ObjStm /N 3 /First %d /Filter /FlateDecode >>", len(hdr.String())),
	}, map[int][]byte{4: content, 6: cmap, 7: objstm}))
	if err != nil {
		t.Fatal(err)
	}
	if text != "HiAB" {
		t.Fatalf("got %q", text)
	}
}

func pdfWithGaps(objs map[int]string, streams map[int][]byte) []byte {
	var b bytes.Buffer
	b.WriteString("%PDF-1.5\n")
	for n := 1; n <= 10; n++ {
		d, ok := objs[n]
		if !ok {
			continue
		}
		b.WriteString(fmt.Sprintf("%d 0 obj\n%s", n, d))
		if s, ok := streams[n]; ok {
			b.WriteString("\nstream\n")
			b.Write(s)
			b.WriteString("\nendstream")
		}
		b.WriteString("\nendobj\n")
	}
	b.WriteString("%%EOF")
	return b.Bytes()
}

func TestExtractRefusals(t *testing.T) {
	if _, _, err := ExtractText([]byte("%PDF-1.4\n1 0 obj\n<< /Encrypt 5 0 R >>\nendobj")); err != errEncrypted {
		t.Fatalf("encrypted: %v", err)
	}
	if _, _, err := ExtractText([]byte("%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] >>\nendobj")); err != errNoText {
		t.Fatalf("no text: %v", err)
	}
	if _, _, err := ExtractText([]byte{0xD0, 0xCF, 0x11, 0xE0, 1, 2, 3}); err != errOldDoc {
		t.Fatalf("old doc: %v", err)
	}
	if _, _, err := ExtractText([]byte("just text")); err == nil {
		t.Fatal("plain text should be refused")
	}
	// Garbage must never panic.
	for _, g := range []string{"%PDF-1.4\n1 0 obj\n<< /Type /Page /Contents 1 0 R >>\nstream\n\x00\xff(((\nendstream\nendobj", "PK\x03\x04garbage", "%PDF-1.7 99999999999 0 obj << /Kids [ 1 0 R"} {
		ExtractText([]byte(g))
	}
}
