import { Text, View } from "react-native";
import { parseMarkdown, type Span } from "@/utils/miniMarkdown";
import { themedStyles } from "@/theme";

const Spans = ({ spans, style }: { spans: Span[]; style?: object }) => (
  <Text style={style}>
    {spans.map((sp, i) => (
      <Text key={i} style={[sp.bold && s.bold, sp.italic && s.italic, sp.code && s.code]}>{sp.text}</Text>
    ))}
  </Text>
);

/** Assistant replies: readable paragraphs, lists, headings and code. Text is selectable. */
export default function RichText({ text }: { text: string }) {
  const blocks = parseMarkdown(text);
  return (
    <View>
      {blocks.map((b, i) => {
        const gap = i === 0 ? null : s.gap;
        if (b.type === "h") return <Text key={i} selectable style={[s.heading, gap]}>{b.spans.map((sp) => sp.text).join("")}</Text>;
        if (b.type === "code") return <View key={i} style={[s.codeBlock, gap]}><Text selectable style={s.codeBlockText}>{b.text}</Text></View>;
        if (b.type === "li") {
          return (
            <View key={i} style={[s.li, i === 0 ? null : s.liGap]}>
              <Text style={s.marker}>{b.marker}</Text>
              <Text selectable style={s.liText}>{b.spans.map((sp, k) => <Text key={k} style={[sp.bold && s.bold, sp.italic && s.italic, sp.code && s.code]}>{sp.text}</Text>)}</Text>
            </View>
          );
        }
        return <Text key={i} selectable style={[s.body, gap]}>{b.spans.map((sp, k) => <Text key={k} style={[sp.bold && s.bold, sp.italic && s.italic, sp.code && s.code]}>{sp.text}</Text>)}</Text>;
      })}
    </View>
  );
}
export { Spans };

const s = themedStyles({
  body: { color: "#302C4C", fontFamily: "Poppins-Regular", fontSize: 14.5, lineHeight: 22 },
  gap: { marginTop: 10 },
  liGap: { marginTop: 4 },
  heading: { color: "#211B59", fontFamily: "Poppins-SemiBold", fontSize: 15.5, lineHeight: 22 },
  li: { flexDirection: "row" },
  marker: { width: 22, color: "#85829B", fontFamily: "Poppins-Medium", fontSize: 14.5, lineHeight: 22 },
  liText: { flex: 1, color: "#302C4C", fontFamily: "Poppins-Regular", fontSize: 14.5, lineHeight: 22 },
  bold: { fontFamily: "Poppins-SemiBold", color: "#211B59" },
  italic: { fontStyle: "italic" },
  code: { fontFamily: "Courier", backgroundColor: "#EEECFF", color: "#2B2478" },
  codeBlock: { backgroundColor: "#F3F2FD", borderRadius: 12, padding: 12 },
  codeBlockText: { fontFamily: "Courier", fontSize: 12.5, lineHeight: 18, color: "#302C4C" },
});
