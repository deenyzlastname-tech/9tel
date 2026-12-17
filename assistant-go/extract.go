package main

// Text extraction for documents the user attaches (PDF and Word .docx), using
// only the Go standard library. The app uploads the file, gets plain text back
// and keeps that text on the phone; nothing is stored here.
//
// PDF: text-based PDFs only (Flate streams, object streams, ToUnicode maps).
// Scanned/image PDFs have no text to extract, and encrypted PDFs are refused.

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxExtractChars = 20000
	maxInflate      = 20 << 20
)

var (
	errEncrypted = errors.New("this PDF is password-protected, so I can't read it")
	errNoText    = errors.New("I found no readable text. It may be a scanned document (pictures of pages)")
	errOldDoc    = errors.New("old .doc files aren't supported; save it as .docx or PDF and attach that")
)

// ExtractText returns the readable text of a PDF or .docx, cut to maxExtractChars.
func ExtractText(data []byte) (text string, truncated bool, err error) {
	defer func() {
		if r := recover(); r != nil { // malformed files must never crash the service
			text, truncated, err = "", false, errors.New("I couldn't read this file; it may be damaged")
		}
	}()
	head := data
	if len(head) > 1024 {
		head = head[:1024]
	}
	switch {
	case bytes.Contains(head, []byte("%PDF-")):
		text, err = pdfText(data)
	case bytes.HasPrefix(data, []byte("PK\x03\x04")):
		text, err = docxText(data)
	case bytes.HasPrefix(data, []byte{0xD0, 0xCF, 0x11, 0xE0}):
		return "", false, errOldDoc
	default:
		return "", false, errors.New("only PDF and Word (.docx) files are supported here")
	}
	if err != nil {
		return "", false, err
	}
	text = tidy(text)
	if strings.TrimSpace(text) == "" {
		return "", false, errNoText
	}
	if utf8.RuneCountInString(text) > maxExtractChars {
		r := []rune(text)
		return string(r[:maxExtractChars]), true, nil
	}
	return text, false, nil
}

var blankRuns = regexp.MustCompile(`\n{3,}`)
var spaceRuns = regexp.MustCompile(`[ \t]{2,}`)
var spaceBeforePunct = regexp.MustCompile(` ([,.;:!?])`)

func tidy(s string) string {
	s = strings.ReplaceAll(s, "\r", "")
	s = strings.ToValidUTF8(s, "")
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		l = spaceBeforePunct.ReplaceAllString(spaceRuns.ReplaceAllString(l, " "), "$1")
		lines[i] = strings.TrimRight(strings.TrimSuffix(strings.TrimRight(l, " \t"), "|"), " \t")
	}
	return strings.TrimSpace(blankRuns.ReplaceAllString(strings.Join(lines, "\n"), "\n\n"))
}

// ---- DOCX -------------------------------------------------------------------

func docxText(data []byte) (string, error) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return "", errors.New("I couldn't read this file; it may be damaged")
	}
	for _, f := range zr.File {
		if f.Name != "word/document.xml" {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return "", err
		}
		defer rc.Close()
		dec := xml.NewDecoder(io.LimitReader(rc, maxInflate))
		var out strings.Builder
		inText := false
		cells := 0
		for {
			tok, err := dec.Token()
			if err == io.EOF {
				break
			}
			if err != nil {
				if out.Len() > 0 {
					break
				}
				return "", errors.New("I couldn't read this file; it may be damaged")
			}
			switch t := tok.(type) {
			case xml.StartElement:
				switch t.Name.Local {
				case "t":
					inText = true
				case "tc":
					cells++
				case "tab":
					out.WriteByte('\t')
				case "br", "cr":
					out.WriteByte('\n')
				}
			case xml.EndElement:
				switch t.Name.Local {
				case "t":
					inText = false
				case "p":
					if cells > 0 {
						out.WriteByte(' ')
					} else {
						out.WriteByte('\n')
					}
				case "tc":
					cells--
					out.WriteString(" | ")
				case "tr":
					out.WriteByte('\n')
				}
			case xml.CharData:
				if inText {
					out.Write(t)
				}
			}
		}
		return out.String(), nil
	}
	return "", errors.New("only Word .docx documents are supported (this file has no document text)")
}

// ---- PDF --------------------------------------------------------------------

type pdfObj struct {
	dict   string
	stream []byte
}

type pdfFile struct {
	objs map[int]*pdfObj
}

var (
	objHead   = regexp.MustCompile(`(\d+)\s+(\d+)\s+obj\b`)
	refRe     = regexp.MustCompile(`(\d+)\s+\d+\s+R`)
	kidsRe    = regexp.MustCompile(`(?s)/Kids\s*\[([^\]]*)\]`)
	pageTypeR = regexp.MustCompile(`/Type\s*/Page(?:[^s]|$)`)
	pagesRef  = regexp.MustCompile(`/Pages\s+(\d+)\s+\d+\s+R`)
	parentRef = regexp.MustCompile(`/Parent\s+(\d+)\s+\d+\s+R`)
	toUniRef  = regexp.MustCompile(`/ToUnicode\s+(\d+)\s+\d+\s+R`)
	fontEntry = regexp.MustCompile(`/([^\s/<>\[\]()]+)\s+(\d+)\s+\d+\s+R`)
	intKey    = func(k string) *regexp.Regexp { return regexp.MustCompile(`/` + k + `\s+(\d+)`) }
	nRe, fRe  = intKey("N"), intKey("First")
)

func inflate(b []byte) []byte {
	zr, err := zlib.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil
	}
	out, _ := io.ReadAll(io.LimitReader(zr, maxInflate)) // keep what decoded even if the tail is damaged
	return out
}

func (o *pdfObj) decoded() []byte {
	if o == nil || o.stream == nil {
		return nil
	}
	if strings.Contains(o.dict, "/FlateDecode") || strings.Contains(o.dict, "/Fl ") || strings.Contains(o.dict, "/Fl]") {
		return inflate(o.stream)
	}
	if strings.Contains(o.dict, "/Filter") {
		return nil // other filters (images, LZW...) are not text we can read
	}
	return o.stream
}

func parsePDF(data []byte) (*pdfFile, error) {
	if bytes.Contains(data, []byte("/Encrypt")) {
		return nil, errEncrypted
	}
	pf := &pdfFile{objs: map[int]*pdfObj{}}
	locs := objHead.FindAllSubmatchIndex(data, -1)
	if len(locs) > 200000 {
		return nil, errors.New("this PDF is too complex to read here")
	}
	for i, m := range locs {
		end := len(data)
		if i+1 < len(locs) {
			end = locs[i+1][0]
		}
		num, _ := strconv.Atoi(string(data[m[2]:m[3]]))
		body := data[m[1]:end]
		o := &pdfObj{}
		if s := bytes.Index(body, []byte("stream")); s >= 0 {
			o.dict = string(body[:s])
			rest := body[s+6:]
			rest = bytes.TrimPrefix(rest, []byte("\r\n"))
			rest = bytes.TrimPrefix(rest, []byte("\n"))
			rest = bytes.TrimPrefix(rest, []byte("\r"))
			if e := bytes.LastIndex(rest, []byte("endstream")); e >= 0 {
				rest = rest[:e]
			}
			o.stream = bytes.TrimRight(rest, "\r\n")
		} else {
			o.dict = string(body)
		}
		pf.objs[num] = o
	}
	// Objects packed inside object streams (PDF 1.5+).
	for _, o := range pf.objs {
		if o.stream == nil || !strings.Contains(o.dict, "/ObjStm") {
			continue
		}
		nm, fm := nRe.FindStringSubmatch(o.dict), fRe.FindStringSubmatch(o.dict)
		if nm == nil || fm == nil {
			continue
		}
		n, _ := strconv.Atoi(nm[1])
		first, _ := strconv.Atoi(fm[1])
		dec := o.decoded()
		if first > len(dec) || n > 100000 {
			continue
		}
		hdr := strings.Fields(string(dec[:first]))
		for i := 0; i+1 < len(hdr) && i/2 < n; i += 2 {
			num, e1 := strconv.Atoi(hdr[i])
			off, e2 := strconv.Atoi(hdr[i+1])
			if e1 != nil || e2 != nil || first+off > len(dec) {
				continue
			}
			endOff := len(dec)
			if i+3 < len(hdr) {
				if nx, err := strconv.Atoi(hdr[i+3]); err == nil && first+nx <= len(dec) && nx >= off {
					endOff = first + nx
				}
			}
			if _, exists := pf.objs[num]; !exists {
				pf.objs[num] = &pdfObj{dict: string(dec[first+off : endOff])}
			}
		}
	}
	return pf, nil
}

// pages returns the page objects in reading order.
func (pf *pdfFile) pages() []int {
	var order []int
	seen := map[int]bool{}
	var walk func(n, depth int)
	walk = func(n, depth int) {
		o := pf.objs[n]
		if o == nil || seen[n] || depth > 25 {
			return
		}
		seen[n] = true
		if k := kidsRe.FindStringSubmatch(o.dict); k != nil {
			for _, r := range refRe.FindAllStringSubmatch(k[1], -1) {
				c, _ := strconv.Atoi(r[1])
				walk(c, depth+1)
			}
			return
		}
		order = append(order, n)
	}
	for n, o := range pf.objs {
		if strings.Contains(o.dict, "/Catalog") {
			if m := pagesRef.FindStringSubmatch(o.dict); m != nil {
				root, _ := strconv.Atoi(m[1])
				walk(root, 0)
			}
			_ = n
			break
		}
	}
	if len(order) == 0 {
		for n, o := range pf.objs {
			if pageTypeR.MatchString(o.dict) {
				order = append(order, n)
			}
		}
		sort.Ints(order)
	}
	return order
}

// balanced returns the "<< ... >>" starting at s[i:], or "".
func balanced(s string, i int) string {
	if i < 0 || i+1 >= len(s) || s[i:i+2] != "<<" {
		return ""
	}
	depth := 0
	for j := i; j+1 < len(s); j++ {
		switch s[j : j+2] {
		case "<<":
			depth++
			j++
		case ">>":
			depth--
			j++
			if depth == 0 {
				return s[i : j+1]
			}
		}
	}
	return ""
}

// dictValue finds /Key in a dict and returns its value as a dictionary text
// (inline << >> or the referenced object's dict).
func (pf *pdfFile) dictValue(dict, key string) string {
	i := strings.Index(dict, "/"+key)
	if i < 0 {
		return ""
	}
	rest := strings.TrimLeft(dict[i+len(key)+1:], " \t\r\n")
	if strings.HasPrefix(rest, "<<") {
		return balanced(rest, 0)
	}
	if m := refRe.FindStringSubmatchIndex(rest); m != nil && m[0] == 0 {
		n, _ := strconv.Atoi(rest[m[2]:m[3]])
		if o := pf.objs[n]; o != nil {
			if d := strings.TrimSpace(o.dict); strings.HasPrefix(d, "<<") {
				return balanced(d, 0)
			}
			return o.dict
		}
	}
	return ""
}

// fontsFor returns font resource name -> font object number, inheriting
// /Resources from parent page-tree nodes.
func (pf *pdfFile) fontsFor(page int) map[string]int {
	n := page
	for depth := 0; depth < 25; depth++ {
		o := pf.objs[n]
		if o == nil {
			break
		}
		if res := pf.dictValue(o.dict, "Resources"); res != "" {
			out := map[string]int{}
			if fd := pf.dictValue(res, "Font"); fd != "" {
				for _, m := range fontEntry.FindAllStringSubmatch(fd, -1) {
					num, _ := strconv.Atoi(m[2])
					out[m[1]] = num
				}
			}
			return out
		}
		p := parentRef.FindStringSubmatch(o.dict)
		if p == nil {
			break
		}
		n, _ = strconv.Atoi(p[1])
	}
	return map[string]int{}
}

func (pf *pdfFile) contentFor(page int) []byte {
	o := pf.objs[page]
	if o == nil {
		return nil
	}
	i := strings.Index(o.dict, "/Contents")
	if i < 0 {
		return nil
	}
	rest := strings.TrimLeft(o.dict[i+9:], " \t\r\n")
	var refs []string
	if strings.HasPrefix(rest, "[") {
		if e := strings.Index(rest, "]"); e > 0 {
			for _, r := range refRe.FindAllStringSubmatch(rest[:e], -1) {
				refs = append(refs, r[1])
			}
		}
	} else if m := refRe.FindStringSubmatchIndex(rest); m != nil && m[0] == 0 {
		refs = append(refs, rest[m[2]:m[3]])
	}
	var buf bytes.Buffer
	for _, r := range refs {
		n, _ := strconv.Atoi(r)
		buf.Write(pf.objs[n].decoded())
		buf.WriteByte('\n')
	}
	return buf.Bytes()
}

// ---- fonts / CMaps ----------------------------------------------------------

type fontMap struct {
	m     map[uint32]string
	width int // bytes per code
}

var (
	bfBlock = regexp.MustCompile(`(?s)begin(bfchar|bfrange)(.*?)end(?:bfchar|bfrange)`)
	hexTok  = regexp.MustCompile(`<([0-9A-Fa-f\s]*)>|\[|\]`)
)

func hexToRunes(h string) string {
	h = strings.Map(func(r rune) rune {
		if r == ' ' || r == '\n' || r == '\r' || r == '\t' {
			return -1
		}
		return r
	}, h)
	if len(h)%2 == 1 {
		h += "0"
	}
	b := make([]byte, len(h)/2)
	for i := range b {
		v, _ := strconv.ParseUint(h[2*i:2*i+2], 16, 8)
		b[i] = byte(v)
	}
	if len(b) == 1 {
		return string(rune(b[0]))
	}
	u := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		u = append(u, binary.BigEndian.Uint16(b[i:]))
	}
	return string(utf16.Decode(u))
}

func hexVal(h string) (uint32, int) {
	h = strings.TrimSpace(h)
	v, _ := strconv.ParseUint(h, 16, 32)
	return uint32(v), (len(h) + 1) / 2
}

func parseCMap(src []byte) *fontMap {
	fm := &fontMap{m: map[uint32]string{}, width: 1}
	for _, blk := range bfBlock.FindAllSubmatch(src, -1) {
		toks := hexTok.FindAllStringSubmatch(string(blk[2]), -1)
		if string(blk[1]) == "bfchar" {
			for i := 0; i+1 < len(toks); i += 2 {
				code, w := hexVal(toks[i][1])
				fm.m[code] = hexToRunes(toks[i+1][1])
				if w > fm.width {
					fm.width = w
				}
			}
			continue
		}
		for i := 0; i+2 < len(toks); {
			lo, w := hexVal(toks[i][1])
			hi, _ := hexVal(toks[i+1][1])
			if w > fm.width {
				fm.width = w
			}
			if hi < lo || hi-lo > 70000 {
				i += 3
				continue
			}
			if toks[i+2][0] == "[" {
				j := i + 3
				for c := lo; j < len(toks) && toks[j][0] != "]"; j, c = j+1, c+1 {
					fm.m[c] = hexToRunes(toks[j][1])
				}
				i = j + 1
				continue
			}
			base := []rune(hexToRunes(toks[i+2][1]))
			for c := lo; c <= hi && len(base) > 0; c++ {
				r := append([]rune{}, base...)
				r[len(r)-1] += rune(c - lo)
				fm.m[c] = string(r)
			}
			i += 3
		}
	}
	if len(fm.m) == 0 {
		return nil
	}
	return fm
}

func (pf *pdfFile) font(num int, cache map[int]*fontMap) *fontMap {
	if fm, ok := cache[num]; ok {
		return fm
	}
	var fm *fontMap
	if o := pf.objs[num]; o != nil {
		if m := toUniRef.FindStringSubmatch(o.dict); m != nil {
			n, _ := strconv.Atoi(m[1])
			fm = parseCMap(pf.objs[n].decoded())
		}
	}
	cache[num] = fm
	return fm
}

func (fm *fontMap) decode(b []byte) string {
	if fm == nil {
		r := make([]rune, len(b))
		for i, c := range b {
			r[i] = rune(c)
		}
		return string(r)
	}
	var sb strings.Builder
	w := fm.width
	for i := 0; i+w <= len(b); i += w {
		var code uint32
		for _, c := range b[i : i+w] {
			code = code<<8 | uint32(c)
		}
		sb.WriteString(fm.m[code])
	}
	return sb.String()
}

// ---- content streams --------------------------------------------------------

type operand struct {
	kind byte // n number, s string, / name, a array
	s    []byte
	n    float64
	arr  []operand
}

func isSpace(c byte) bool {
	return c == ' ' || c == '\n' || c == '\r' || c == '\t' || c == '\f' || c == 0
}
func isDelim(c byte) bool {
	return isSpace(c) || strings.IndexByte("()<>[]{}/%", c) >= 0
}

func readLiteral(b []byte, i int) ([]byte, int) { // b[i] == '('
	var out []byte
	depth := 0
	for i < len(b) {
		c := b[i]
		i++
		switch c {
		case '(':
			if depth > 0 {
				out = append(out, c)
			}
			depth++
		case ')':
			depth--
			if depth == 0 {
				return out, i
			}
			out = append(out, c)
		case '\\':
			if i >= len(b) {
				return out, i
			}
			e := b[i]
			i++
			switch e {
			case 'n':
				out = append(out, '\n')
			case 'r':
				out = append(out, '\r')
			case 't':
				out = append(out, '\t')
			case 'b':
				out = append(out, '\b')
			case 'f':
				out = append(out, '\f')
			case '\r':
				if i < len(b) && b[i] == '\n' {
					i++
				}
			case '\n':
			default:
				if e >= '0' && e <= '7' {
					v := int(e - '0')
					for k := 0; k < 2 && i < len(b) && b[i] >= '0' && b[i] <= '7'; k++ {
						v = v*8 + int(b[i]-'0')
						i++
					}
					out = append(out, byte(v))
				} else {
					out = append(out, e)
				}
			}
		default:
			out = append(out, c)
		}
	}
	return out, i
}

func readHex(b []byte, i int) ([]byte, int) { // b[i] == '<'
	j := bytes.IndexByte(b[i:], '>')
	if j < 0 {
		return nil, len(b)
	}
	h := strings.Map(func(r rune) rune {
		if isSpace(byte(r)) {
			return -1
		}
		return r
	}, string(b[i+1:i+j]))
	if len(h)%2 == 1 {
		h += "0"
	}
	out := make([]byte, 0, len(h)/2)
	for k := 0; k+1 < len(h); k += 2 {
		v, _ := strconv.ParseUint(h[k:k+2], 16, 8)
		out = append(out, byte(v))
	}
	return out, i + j + 1
}

type textState struct {
	out   strings.Builder
	font  *fontMap
	lastY float64
	haveY bool
}

func (t *textState) space() {
	s := t.out.String()
	if s != "" && !strings.HasSuffix(s, " ") && !strings.HasSuffix(s, "\n") {
		t.out.WriteByte(' ')
	}
}
func (t *textState) newline() {
	s := t.out.String()
	if s != "" && !strings.HasSuffix(s, "\n") {
		t.out.WriteByte('\n')
	}
}
func (t *textState) show(b []byte) { t.out.WriteString(t.font.decode(b)) }

func (pf *pdfFile) pageText(page int, cache map[int]*fontMap) string {
	data := pf.contentFor(page)
	fonts := pf.fontsFor(page)
	ts := &textState{}
	var stack []operand
	push := func(o operand) {
		if len(stack) < 64 {
			stack = append(stack, o)
		}
	}
	var arrays [][]operand
	add := func(o operand) {
		if n := len(arrays); n > 0 {
			arrays[n-1] = append(arrays[n-1], o)
			return
		}
		push(o)
	}
	num := func(k int) float64 {
		if k >= 0 && k < len(stack) && stack[k].kind == 'n' {
			return stack[k].n
		}
		return 0
	}
	i := 0
	for i < len(data) {
		c := data[i]
		switch {
		case isSpace(c):
			i++
		case c == '%':
			for i < len(data) && data[i] != '\n' && data[i] != '\r' {
				i++
			}
		case c == '(':
			s, n := readLiteral(data, i)
			i = n
			add(operand{kind: 's', s: s})
		case c == '<' && i+1 < len(data) && data[i+1] == '<':
			i += 2
		case c == '>' && i+1 < len(data) && data[i+1] == '>':
			i += 2
		case c == '<':
			s, n := readHex(data, i)
			i = n
			add(operand{kind: 's', s: s})
		case c == '[':
			arrays = append(arrays, nil)
			i++
		case c == ']':
			if n := len(arrays); n > 0 {
				arr := arrays[n-1]
				arrays = arrays[:n-1]
				add(operand{kind: 'a', arr: arr})
			}
			i++
		case c == '/':
			j := i + 1
			for j < len(data) && !isDelim(data[j]) {
				j++
			}
			add(operand{kind: '/', s: data[i+1 : j]})
			i = j
		case c == '{' || c == '}' || c == ')' || c == '>':
			i++
		default:
			j := i
			for j < len(data) && !isDelim(data[j]) {
				j++
			}
			if j == i {
				i++
				continue
			}
			tok := string(data[i:j])
			i = j
			if f, err := strconv.ParseFloat(tok, 64); err == nil {
				add(operand{kind: 'n', n: f})
				continue
			}
			switch tok {
			case "Tf":
				if len(stack) >= 2 && stack[len(stack)-2].kind == '/' {
					if fn, ok := fonts[string(stack[len(stack)-2].s)]; ok {
						ts.font = pf.font(fn, cache)
					} else {
						ts.font = nil
					}
				}
			case "Tj":
				if n := len(stack); n > 0 && stack[n-1].kind == 's' {
					ts.show(stack[n-1].s)
				}
			case "'", "\"":
				ts.newline()
				if n := len(stack); n > 0 && stack[n-1].kind == 's' {
					ts.show(stack[n-1].s)
				}
			case "TJ":
				if n := len(stack); n > 0 && stack[n-1].kind == 'a' {
					for _, it := range stack[n-1].arr {
						if it.kind == 's' {
							ts.show(it.s)
						} else if it.kind == 'n' && it.n < -250 {
							ts.space()
						}
					}
				}
			case "Td", "TD":
				if len(stack) >= 2 {
					tx, ty := num(len(stack)-2), num(len(stack)-1)
					if ty != 0 {
						ts.newline()
					} else if tx > 0 {
						ts.space()
					}
				}
			case "T*":
				ts.newline()
			case "Tm":
				if len(stack) >= 6 {
					y := num(len(stack) - 1)
					if ts.haveY && y != ts.lastY {
						ts.newline()
					} else if ts.haveY {
						ts.space()
					}
					ts.lastY, ts.haveY = y, true
				}
			case "ET":
				ts.newline()
				ts.haveY = false
			case "BI": // inline image: skip its binary data
				if k := bytes.Index(data[i:], []byte("EI")); k >= 0 {
					i += k + 2
				} else {
					i = len(data)
				}
			}
			stack = stack[:0]
			arrays = arrays[:0]
		}
	}
	return ts.out.String()
}

func pdfText(data []byte) (string, error) {
	pf, err := parsePDF(data)
	if err != nil {
		return "", err
	}
	cache := map[int]*fontMap{}
	var out strings.Builder
	for n, p := range pf.pages() {
		if n >= 300 || out.Len() > 400000 {
			break
		}
		out.WriteString(pf.pageText(p, cache))
		out.WriteString("\n\n")
	}
	return out.String(), nil
}
