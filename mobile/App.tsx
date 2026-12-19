import React, { useCallback, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from "react-native";

const API_BASE_URL = "https://fame-marketplace.cashmonarch.workers.dev";
const WEBSITE_URL = "https://fame-marketplace.cashmonarch.workers.dev";

const services = [
  { title: "Airtime", detail: "Top up supported networks", mark: "A" },
  { title: "Data", detail: "Browse available data plans", mark: "D" },
  { title: "Electricity", detail: "Pay supported power bills", mark: "E" },
  { title: "Cable TV", detail: "Manage TV subscriptions", mark: "TV" },
  { title: "Gift Cards", detail: "Digital cards and vouchers", mark: "G" },
  { title: "Exam PINs", detail: "Education PIN services", mark: "P" },
];

export default function App() {
  const [connection, setConnection] = useState<"idle" | "checking" | "online" | "offline">("idle");

  const checkConnection = useCallback(async () => {
    setConnection("checking");
    try {
      const response = await fetch(`${API_BASE_URL}/api/health`);
      const data = await response.json();
      setConnection(response.ok && data?.success ? "online" : "offline");
    } catch {
      setConnection("offline");
    }
  }, []);

  const openWebsite = useCallback(async () => {
    await Linking.openURL(WEBSITE_URL);
  }, []);

  const connectionLabel = {
    idle: "Not checked yet",
    checking: "Checking FAME services…",
    online: "FAME services are reachable",
    offline: "Could not reach FAME services",
  }[connection];

  return (
    <View style={styles.screen}>
      <StatusBar barStyle="light-content" backgroundColor={COLORS.black} />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <View>
            <Text style={styles.brand}><Text style={styles.crown}>♛</Text> FAME</Text>
            <Text style={styles.tagline}>EXCELLENCE WITHOUT LIMITS</Text>
          </View>
          <View style={styles.livePill}>
            <View style={[styles.liveDot, connection === "online" && styles.liveDotOn]} />
            <Text style={styles.liveText}>{connection === "online" ? "CONNECTED" : "MOBILE"}</Text>
          </View>
        </View>

        <View style={styles.hero}>
          <Text style={styles.eyebrow}>WELCOME TO FAME</Text>
          <Text style={styles.heroTitle}>Everyday services.{ "\n" }One marketplace.</Text>
          <Text style={styles.heroBody}>
            Your digital services and business marketplace, designed to make everyday transactions simpler.
          </Text>
          <Pressable style={styles.primaryButton} onPress={openWebsite}>
            <Text style={styles.primaryButtonText}>VISIT FAME</Text>
          </Pressable>
        </View>

        <View style={styles.sectionHeading}>
          <Text style={styles.sectionTitle}>Explore services</Text>
          <Text style={styles.sectionHint}>Available categories</Text>
        </View>
        <View style={styles.serviceGrid}>
          {services.map((service) => (
            <View key={service.title} style={styles.serviceCard}>
              <View style={styles.serviceMark}>
                <Text style={styles.serviceMarkText}>{service.mark}</Text>
              </View>
              <Text style={styles.serviceTitle}>{service.title}</Text>
              <Text style={styles.serviceDetail}>{service.detail}</Text>
            </View>
          ))}
        </View>

        <View style={styles.connectionCard}>
          <View style={styles.connectionCopy}>
            <Text style={styles.connectionTitle}>Platform connection</Text>
            <Text style={styles.connectionBody}>{connectionLabel}</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            disabled={connection === "checking"}
            style={({ pressed }) => [styles.checkButton, pressed && styles.pressed, connection === "checking" && styles.disabled]}
            onPress={checkConnection}
          >
            {connection === "checking"
              ? <ActivityIndicator color={COLORS.gold} />
              : <Text style={styles.checkButtonText}>CHECK</Text>}
          </Pressable>
        </View>

        <View style={styles.footer}>
          <Text style={styles.footerBrand}>♛ FAME</Text>
          <Text style={styles.footerText}>EXCELLENCE WITHOUT LIMITS.</Text>
          <Text style={styles.footerNote}>One account across the FAME website and mobile app.</Text>
        </View>
      </ScrollView>
    </View>
  );
}

const COLORS = {
  purple: "#54208B",
  gold: "#D4AF37",
  black: "#080808",
  panel: "#17121E",
  muted: "#BDB5C8",
  white: "#FFFFFF",
};

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.black },
  content: { paddingHorizontal: 20, paddingTop: (StatusBar.currentHeight || 0) + 18, paddingBottom: 34 },
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 26 },
  brand: { color: COLORS.gold, fontSize: 27, fontWeight: "900", letterSpacing: 2 },
  crown: { color: COLORS.gold },
  tagline: { color: COLORS.muted, fontSize: 9, letterSpacing: 2, marginTop: 3 },
  livePill: { flexDirection: "row", alignItems: "center", gap: 7, borderWidth: 1, borderColor: "#51432A", borderRadius: 20, paddingHorizontal: 11, paddingVertical: 7 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: COLORS.gold },
  liveDotOn: { backgroundColor: "#64C98B" },
  liveText: { color: COLORS.gold, fontSize: 9, fontWeight: "800", letterSpacing: 1 },
  hero: { backgroundColor: COLORS.purple, borderRadius: 18, padding: 22, borderWidth: 1, borderColor: COLORS.gold, marginBottom: 30 },
  eyebrow: { color: "#F1DFA5", fontSize: 10, fontWeight: "800", letterSpacing: 2, marginBottom: 12 },
  heroTitle: { color: COLORS.white, fontSize: 31, lineHeight: 38, fontWeight: "900" },
  heroBody: { color: "#F0EAF5", fontSize: 14, lineHeight: 22, marginTop: 12, marginBottom: 20 },
  primaryButton: { alignSelf: "flex-start", backgroundColor: COLORS.gold, borderRadius: 8, paddingHorizontal: 18, paddingVertical: 13 },
  primaryButtonText: { color: COLORS.black, fontSize: 11, fontWeight: "900", letterSpacing: 1 },
  sectionHeading: { marginBottom: 14 },
  sectionTitle: { color: COLORS.white, fontSize: 20, fontWeight: "800" },
  sectionHint: { color: COLORS.muted, fontSize: 12, marginTop: 4 },
  serviceGrid: { flexDirection: "row", flexWrap: "wrap", gap: 11 },
  serviceCard: { width: "48%", minHeight: 135, backgroundColor: COLORS.panel, borderWidth: 1, borderColor: "#403449", borderRadius: 12, padding: 14 },
  serviceMark: { width: 31, height: 31, borderRadius: 9, backgroundColor: COLORS.purple, borderWidth: 1, borderColor: COLORS.gold, alignItems: "center", justifyContent: "center", marginBottom: 12 },
  serviceMarkText: { color: COLORS.gold, fontSize: 12, fontWeight: "900" },
  serviceTitle: { color: COLORS.white, fontSize: 14, fontWeight: "800" },
  serviceDetail: { color: COLORS.muted, fontSize: 11, lineHeight: 16, marginTop: 5 },
  connectionCard: { marginTop: 24, padding: 15, borderRadius: 12, backgroundColor: "#130F18", borderWidth: 1, borderColor: "#403449", flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
  connectionCopy: { flex: 1 },
  connectionTitle: { color: COLORS.gold, fontSize: 13, fontWeight: "800" },
  connectionBody: { color: COLORS.muted, fontSize: 11, marginTop: 5 },
  checkButton: { minWidth: 75, minHeight: 38, borderRadius: 7, borderWidth: 1, borderColor: COLORS.gold, alignItems: "center", justifyContent: "center", paddingHorizontal: 12 },
  checkButtonText: { color: COLORS.gold, fontSize: 10, fontWeight: "900", letterSpacing: 1 },
  pressed: { opacity: 0.75 },
  disabled: { opacity: 0.5 },
  footer: { alignItems: "center", marginTop: 34, paddingTop: 22, borderTopWidth: 1, borderTopColor: "#403449" },
  footerBrand: { color: COLORS.gold, fontSize: 20, fontWeight: "900", letterSpacing: 2 },
  footerText: { color: COLORS.gold, fontSize: 9, letterSpacing: 2, marginTop: 5 },
  footerNote: { color: COLORS.muted, fontSize: 10, marginTop: 12, textAlign: "center" },
});
