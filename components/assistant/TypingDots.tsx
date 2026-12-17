import { useEffect, useRef } from "react";
import { Animated, Easing, View } from "react-native";
import { themedStyles } from "@/theme";

/** Three softly pulsing dots: "Aboki is working". */
export default function TypingDots() {
  const values = useRef([new Animated.Value(0.3), new Animated.Value(0.3), new Animated.Value(0.3)]).current;
  useEffect(() => {
    const loops = values.map((v, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(i * 160),
          Animated.timing(v, { toValue: 1, duration: 380, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
          Animated.timing(v, { toValue: 0.3, duration: 380, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
          Animated.delay(320 - i * 160),
        ])
      )
    );
    loops.forEach((l) => l.start());
    return () => loops.forEach((l) => l.stop());
  }, [values]);
  return (
    <View style={s.row} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {values.map((v, i) => (
        <Animated.View key={i} style={[s.dot, { opacity: v, transform: [{ scale: v.interpolate({ inputRange: [0.3, 1], outputRange: [0.8, 1.1] }) }] }]} />
      ))}
    </View>
  );
}

const s = themedStyles({
  row: { flexDirection: "row", alignItems: "center", height: 20 },
  dot: { height: 7, width: 7, borderRadius: 4, backgroundColor: "#5F56C6", marginRight: 5 },
});
