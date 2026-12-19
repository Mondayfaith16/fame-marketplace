import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme,
} from "react-native";
import * as SecureStore from "expo-secure-store";

const API_BASE_URL = "https://fame-marketplace.cashmonarch.workers.dev";
const WEBSITE_URL = API_BASE_URL;
const TOKEN_KEY = "fame_mobile_session";
const THEME_KEY = "fame_mobile_theme";
const PENDING_WALLET_REFERENCE_KEY = "fame_pending_wallet_reference";

type FameUser = {
  id: string;
  fullName: string;
  email: string;
  accountType: "customer" | "vendor" | "admin" | string;
};

type CustomerWallet = { balanceNaira: number; transactions: Array<{ transaction_type: string; amount_kobo: number; status: string; description: string; created_at: string }> };
type MarketplaceService = { id: string; name: string; category: string; description?: string | null; price_kobo: number; business_name: string };
type CustomerOrder = { id: string; total_amount_kobo: number; status: string; payment_status?: string | null; service_name?: string | null; service_category?: string | null; business_name?: string | null; created_at: string };
type VendorSummary = { totalSalesNaira: number; transactionCount: number; serviceCount: number; availableBalanceNaira: number; pendingEarningsNaira: number; totalCommissionNaira: number };
type ThemeMode = "light" | "dark" | "system";


async function readUser(token: string): Promise<FameUser | null> {
  const response = await fetch(`${API_BASE_URL}/api/me`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  const data = await response.json();
  if (!response.ok || !data?.success || !data?.user) return null;
  return data.user as FameUser;
}

function formatNaira(amount: number): string {
  return new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 2 }).format(amount || 0);
}

export default function App() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [user, setUser] = useState<FameUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [connection, setConnection] = useState<"idle" | "checking" | "online" | "offline">("idle");
  const [wallet, setWallet] = useState<CustomerWallet | null>(null);
  const [marketplaceServices, setMarketplaceServices] = useState<MarketplaceService[]>([]);
  const [customerOrders, setCustomerOrders] = useState<CustomerOrder[]>([]);
  const [orderWorking, setOrderWorking] = useState<string | null>(null);
  const [fundingAmount, setFundingAmount] = useState("1000");
  const [fundingWorking, setFundingWorking] = useState(false);
  const [pendingWalletReference, setPendingWalletReference] = useState<string | null>(null);
  const [vendorSummary, setVendorSummary] = useState<VendorSummary | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardMessage, setDashboardMessage] = useState("");
  const [themeMode, setThemeMode] = useState<ThemeMode>("system");
  const [themeLoaded, setThemeLoaded] = useState(false);
  const systemScheme = useColorScheme();
  const resolvedTheme = themeMode === "system" ? (systemScheme === "light" ? "light" : "dark") : themeMode;
  const palette = resolvedTheme === "dark" ? DARK_COLORS : LIGHT_COLORS;
  const styles = useMemo(() => createStyles(palette), [palette]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const savedTheme = await SecureStore.getItemAsync(THEME_KEY);
        if (active && (savedTheme === "light" || savedTheme === "dark" || savedTheme === "system")) setThemeMode(savedTheme);
        if (active) setThemeLoaded(true);
        const savedWalletReference = await SecureStore.getItemAsync(PENDING_WALLET_REFERENCE_KEY);
        if (active && savedWalletReference) setPendingWalletReference(savedWalletReference);
        const savedToken = await SecureStore.getItemAsync(TOKEN_KEY);
        if (savedToken) {
          const savedUser = await readUser(savedToken);
          if (active && savedUser) {
            setToken(savedToken);
            setUser(savedUser);
          } else if (active) {
            await SecureStore.deleteItemAsync(TOKEN_KEY);
          }
        }
      } catch {
        if (active) setMessage("Unable to restore your saved sign-in. Please sign in again.");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!token || !user) return;
    let active = true;
    setDashboardLoading(true);
    setDashboardMessage("");
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    (async () => {
      try {
        if (user.accountType === "customer") {
          const [walletResponse, servicesResponse, ordersResponse] = await Promise.all([
            fetch(`${API_BASE_URL}/api/customer/wallet`, { headers }),
            fetch(`${API_BASE_URL}/api/customer/services`, { headers }),
            fetch(`${API_BASE_URL}/api/customer/orders`, { headers }),
          ]);
          const [walletData, servicesData, ordersData] = await Promise.all([walletResponse.json(), servicesResponse.json(), ordersResponse.json()]);
          if (!active) return;
          if (walletResponse.ok && walletData?.success) {
            setWallet({ balanceNaira: Number(walletData.balanceNaira || 0), transactions: Array.isArray(walletData.transactions) ? walletData.transactions : [] });
          } else {
            setDashboardMessage(walletData?.message || "Your wallet could not be loaded.");
          }
          if (ordersResponse.ok && ordersData?.success) setCustomerOrders(Array.isArray(ordersData.orders) ? ordersData.orders : []);
          if (servicesResponse.ok && servicesData?.success) {
            setMarketplaceServices(Array.isArray(servicesData.services) ? servicesData.services : []);
            setDashboardMessage(servicesData.total === 0 ? "Your account is connected. Approved marketplace services will appear here when available." : `${servicesData.total} approved marketplace service(s) are available.`);
          } else {
            setDashboardMessage(servicesData?.message || "Your marketplace services could not be loaded.");
          }
        } else if (user.accountType === "vendor") {
          const response = await fetch(`${API_BASE_URL}/api/vendor/summary`, { headers });
          const data = await response.json();
          if (!active) return;
          if (response.ok && data?.success) setVendorSummary(data as VendorSummary);
          else setDashboardMessage(data?.message || "Your vendor summary could not be loaded.");
        }
      } catch {
        if (active) setDashboardMessage("We could not load your account information. Please check your connection.");
      } finally {
        if (active) setDashboardLoading(false);
      }
    })();
    return () => { active = false; };
  }, [token, user]);

  useEffect(() => {
    if (!themeLoaded) return;
    SecureStore.setItemAsync(THEME_KEY, themeMode).catch(() => {
      setMessage("Your theme choice could not be saved on this device.");
    });
  }, [themeMode, themeLoaded]);

  const renderThemePicker = () => (
    <View style={styles.themeSection}>
      <Text style={styles.themeLabel}>APPEARANCE</Text>
      <View style={styles.themePicker}>
        {(["light", "dark", "system"] as ThemeMode[]).map((mode) => (
          <Pressable key={mode} accessibilityRole="button"
            accessibilityState={{ selected: themeMode === mode }}
            onPress={() => setThemeMode(mode)}
            style={[styles.themeOption, themeMode === mode && styles.themeOptionSelected]}>
            <Text style={[styles.themeOptionText, themeMode === mode && styles.themeOptionTextSelected]}>
              {mode === "system" ? "Automatic" : mode === "light" ? "Light" : "Dark"}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );

  const signIn = useCallback(async () => {
    if (!email.trim() || !password) {
      setMessage("Enter your email address and password.");
      return;
    }
    setWorking(true);
    setMessage("");
    try {
      const response = await fetch(`${API_BASE_URL}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ email: email.trim().toLowerCase(), password, client: "mobile" }),
      });
      const data = await response.json();
      if (!response.ok || !data?.success || !data?.token) {
        setMessage(data?.message || "Sign-in failed. Please try again.");
        return;
      }
      await SecureStore.setItemAsync(TOKEN_KEY, data.token);
      setToken(data.token);
      setUser(data.user as FameUser);
      setPassword("");
    } catch {
      setMessage("Could not connect to FAME. Check your internet connection and try again.");
    } finally {
      setWorking(false);
    }
  }, [email, password]);

  const signOut = useCallback(async () => {
    setWorking(true);
    try {
      if (token) {
        await fetch(`${API_BASE_URL}/api/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
      }
    } catch {
      // The local credential is still removed if the network is unavailable.
    } finally {
      await SecureStore.deleteItemAsync(TOKEN_KEY);
      setToken(null);
      setUser(null);
      setPassword("");
      setMessage("");
      setWorking(false);
    }
  }, [token]);

  const refreshCustomerData = useCallback(async () => {
    if (!token) return;
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    const [walletResponse, ordersResponse] = await Promise.all([
      fetch(`${API_BASE_URL}/api/customer/wallet`, { headers }),
      fetch(`${API_BASE_URL}/api/customer/orders`, { headers }),
    ]);
    const [walletData, ordersData] = await Promise.all([walletResponse.json(), ordersResponse.json()]);
    if (walletResponse.ok && walletData?.success) setWallet({ balanceNaira: Number(walletData.balanceNaira || 0), transactions: Array.isArray(walletData.transactions) ? walletData.transactions : [] });
    if (ordersResponse.ok && ordersData?.success) setCustomerOrders(Array.isArray(ordersData.orders) ? ordersData.orders : []);
  }, [token]);

  const startWalletFunding = useCallback(async () => {
    if (!token) return;
    const amountNaira = Number(fundingAmount.replace(/,/g, "").trim());
    if (!Number.isFinite(amountNaira) || !Number.isSafeInteger(Math.round(amountNaira * 100)) || amountNaira < 100 || amountNaira > 10000000) {
      Alert.alert("Check the amount", "Enter an amount from ₦100 to ₦10,000,000.");
      return;
    }
    setFundingWorking(true);
    try {
      const response = await fetch(`${API_BASE_URL}/api/customer/wallet/checkout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ amountNaira }),
      });
      const data = await response.json();
      if (!response.ok || !data?.success || typeof data.checkoutUrl !== "string" || typeof data.paymentReference !== "string") {
        Alert.alert("Unable to start payment", data?.message || "Please try again.");
        return;
      }
      await SecureStore.setItemAsync(PENDING_WALLET_REFERENCE_KEY, data.paymentReference);
      setPendingWalletReference(data.paymentReference);
      await Linking.openURL(data.checkoutUrl);
    } catch {
      Alert.alert("Payment could not open", "We could not open Flutterwave checkout. Your wallet has not been credited.");
    } finally {
      setFundingWorking(false);
    }
  }, [token, fundingAmount]);

  const verifyWalletFunding = useCallback(async () => {
    if (!token || !pendingWalletReference) return;
    setFundingWorking(true);
    try {
      const response = await fetch(`${API_BASE_URL}/api/customer/wallet/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ tx_ref: pendingWalletReference }),
      });
      const data = await response.json();
      if (response.ok && data?.success && data.paymentStatus === "successful") {
        await SecureStore.deleteItemAsync(PENDING_WALLET_REFERENCE_KEY);
        setPendingWalletReference(null);
        await refreshCustomerData();
        Alert.alert("Wallet funded", data.message || "Your verified deposit has been added to your FAME wallet.");
      } else {
        Alert.alert("Payment not confirmed", data?.message || "Flutterwave has not confirmed this deposit yet. You can verify again shortly.");
      }
    } catch {
      Alert.alert("Verification unavailable", "We could not verify the payment. Your wallet will only be credited after Flutterwave confirms it. Please try again.");
    } finally {
      setFundingWorking(false);
    }
  }, [token, pendingWalletReference, refreshCustomerData]);

  const placeCustomerOrder = useCallback((service: MarketplaceService) => {
    Alert.alert("Place order", `Create an order for ${service.name} from ${service.business_name} at ${formatNaira(Number(service.price_kobo) / 100)}? You will not be charged until you choose to pay.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Continue", onPress: async () => {
        if (!token) return;
        setOrderWorking(service.id);
        try {
          const response = await fetch(`${API_BASE_URL}/api/customer/orders`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ productId: service.id, quantity: 1 }),
          });
          const data = await response.json();
          if (!response.ok || !data?.success) {
            Alert.alert("Order not created", data?.message || "Please try again.");
            return;
          }
          await refreshCustomerData();
          Alert.alert("Order created", "Your order is awaiting payment. Open My Orders when you are ready to pay.");
        } catch {
          Alert.alert("Connection problem", "We could not create your order. Please check your internet and try again.");
        } finally {
          setOrderWorking(null);
        }
      } },
    ]);
  }, [token, refreshCustomerData]);

  const payCustomerOrder = useCallback(async (order: CustomerOrder) => {
    if (!token) return;
    Alert.alert("Pay from FAME wallet", `Pay ${formatNaira(Number(order.total_amount_kobo) / 100)} for ${order.service_name || "this order"}? This will debit your wallet.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Pay now", onPress: async () => {
        setOrderWorking(order.id);
        try {
          const response = await fetch(`${API_BASE_URL}/api/customer/payments/wallet`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ orderId: order.id }),
          });
          const data = await response.json();
          Alert.alert(response.ok && data?.success ? "Payment successful" : "Payment not completed", data?.message || "Please refresh your orders and wallet.");
          await refreshCustomerData();
        } catch {
          Alert.alert("Connection problem", "We could not confirm the payment. Refresh My Orders and your wallet before trying again.");
        } finally {
          setOrderWorking(null);
        }
      } },
    ]);
  }, [token, refreshCustomerData]);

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

  if (loading) {
    return (
      <View style={styles.loadingScreen}>
        <StatusBar barStyle={resolvedTheme === "dark" ? "light-content" : "dark-content"} backgroundColor={palette.background} />
        <Text style={styles.brand}><Text style={styles.crown}>♛</Text> FAME</Text>
        <ActivityIndicator color={palette.gold} style={{ marginTop: 20 }} />
      </View>
    );
  }

  if (!user) {
    return (
      <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <StatusBar barStyle={resolvedTheme === "dark" ? "light-content" : "dark-content"} backgroundColor={palette.background} />
        <ScrollView contentContainerStyle={styles.authContent} keyboardShouldPersistTaps="handled">
          <Text style={styles.brand}><Text style={styles.crown}>♛</Text> FAME</Text>
          <Text style={styles.tagline}>EXCELLENCE WITHOUT LIMITS</Text>
          {renderThemePicker()}
          <View style={styles.authCard}>
            <Text style={styles.eyebrow}>WELCOME BACK</Text>
            <Text style={styles.authTitle}>Sign in to FAME</Text>
            <Text style={styles.authBody}>Use the same email address and password you use on the FAME website.</Text>
            <Text style={styles.fieldLabel}>EMAIL ADDRESS</Text>
            <TextInput
              value={email}
              onChangeText={setEmail}
              placeholder="Enter your email"
              placeholderTextColor="#82798B"
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              textContentType="emailAddress"
              style={styles.input}
            />
            <Text style={styles.fieldLabel}>PASSWORD</Text>
            <TextInput
              value={password}
              onChangeText={setPassword}
              placeholder="Enter your password"
              placeholderTextColor="#82798B"
              secureTextEntry
              textContentType="password"
              style={styles.input}
              onSubmitEditing={signIn}
              returnKeyType="go"
            />
            {!!message && <Text accessibilityLiveRegion="polite" style={styles.errorText}>{message}</Text>}
            <Pressable
              accessibilityRole="button"
              disabled={working}
              style={({ pressed }) => [styles.primaryButton, pressed && styles.pressed, working && styles.disabled]}
              onPress={signIn}
            >
              {working ? <ActivityIndicator color={palette.buttonText} /> : <Text style={styles.primaryButtonText}>SIGN IN</Text>}
            </Pressable>
            <Pressable style={styles.websiteButton} onPress={openWebsite}>
              <Text style={styles.websiteButtonText}>CREATE AN ACCOUNT ON FAME WEBSITE</Text>
            </Pressable>
          </View>
          <Text style={styles.secureNote}>Your sign-in token is stored securely on this device.</Text>
        </ScrollView>
      </KeyboardAvoidingView>
    );
  }

  return (
    <View style={styles.screen}>
      <StatusBar barStyle={resolvedTheme === "dark" ? "light-content" : "dark-content"} backgroundColor={palette.background} />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <View>
            <Text style={styles.brand}><Text style={styles.crown}>♛</Text> FAME</Text>
            <Text style={styles.tagline}>EXCELLENCE WITHOUT LIMITS</Text>
          </View>
          <Pressable style={styles.signOutButton} onPress={signOut} disabled={working}>
            <Text style={styles.signOutText}>{working ? "..." : "SIGN OUT"}</Text>
          </Pressable>
        </View>

        {renderThemePicker()}

        <View style={styles.hero}>
          <Text style={styles.eyebrow}>YOUR FAME ACCOUNT</Text>
          <Text style={styles.heroTitle}>Welcome, {user.fullName.split(" ")[0]}.</Text>
          <Text style={styles.heroBody}>{user.email}</Text>
          <View style={styles.accountPill}><Text style={styles.accountPillText}>{user.accountType.toUpperCase()} ACCOUNT</Text></View>
        </View>

        {user.accountType === "customer" && (
          <View style={styles.statsCard}>
            <Text style={styles.statsLabel}>WALLET BALANCE</Text>
            <Text style={styles.statsValue}>{dashboardLoading && !wallet ? "Loading…" : formatNaira(wallet?.balanceNaira || 0)}</Text>
            <Text style={styles.statsHint}>Shared with your FAME website account</Text>
            {!!wallet && <Text style={styles.statsHint}>{wallet.transactions.length} wallet transaction(s) in your history</Text>}
            <Text style={styles.fieldLabel}>ADD MONEY TO WALLET (₦)</Text>
            <TextInput
              value={fundingAmount}
              onChangeText={setFundingAmount}
              placeholder="Enter amount (minimum ₦100)"
              placeholderTextColor="#82798B"
              keyboardType="decimal-pad"
              style={styles.input}
              editable={!fundingWorking}
            />
            <Pressable style={styles.orderButton} disabled={fundingWorking || !!pendingWalletReference} onPress={startWalletFunding}>
              {fundingWorking ? <ActivityIndicator color={palette.buttonText} /> : <Text style={styles.orderButtonText}>{pendingWalletReference ? "VERIFY YOUR PENDING DEPOSIT BELOW" : "CONTINUE TO FLUTTERWAVE"}</Text>}
            </Pressable>
            {!!pendingWalletReference && (
              <View style={styles.pendingFunding}>
                <Text style={styles.serviceDetail}>A wallet payment is awaiting confirmation. Return here after checkout to verify it.</Text>
                <Pressable style={styles.orderButton} disabled={fundingWorking} onPress={verifyWalletFunding}>
                  {fundingWorking ? <ActivityIndicator color={palette.buttonText} /> : <Text style={styles.orderButtonText}>I HAVE PAID — VERIFY DEPOSIT</Text>}
                </Pressable>
              </View>
            )}
          </View>
        )}

        {user.accountType === "vendor" && (
          <View style={styles.statsCard}>
            <Text style={styles.statsLabel}>VENDOR OVERVIEW</Text>
            {dashboardLoading && !vendorSummary ? <ActivityIndicator color={palette.gold} /> : vendorSummary ? (
              <View style={styles.metricGrid}>
                <View style={styles.metric}><Text style={styles.metricLabel}>AVAILABLE BALANCE</Text><Text style={styles.metricValue}>{formatNaira(vendorSummary.availableBalanceNaira)}</Text></View>
                <View style={styles.metric}><Text style={styles.metricLabel}>TOTAL SALES</Text><Text style={styles.metricValue}>{formatNaira(vendorSummary.totalSalesNaira)}</Text></View>
                <View style={styles.metric}><Text style={styles.metricLabel}>SERVICES</Text><Text style={styles.metricValue}>{vendorSummary.serviceCount}</Text></View>
                <View style={styles.metric}><Text style={styles.metricLabel}>TRANSACTIONS</Text><Text style={styles.metricValue}>{vendorSummary.transactionCount}</Text></View>
              </View>
            ) : <Text style={styles.statsHint}>Vendor figures will appear when your profile is available.</Text>}
          </View>
        )}

        {!!dashboardMessage && <Text style={styles.dashboardMessage}>{dashboardMessage}</Text>}

        {user.accountType === "customer" && (
          <>
            <View style={styles.sectionHeading}>
              <Text style={styles.sectionTitle}>Marketplace services</Text>
              <Text style={styles.sectionHint}>Live services approved on your FAME website</Text>
            </View>
            {dashboardLoading && marketplaceServices.length === 0 ? (
              <ActivityIndicator color={palette.gold} style={{ marginVertical: 22 }} />
            ) : marketplaceServices.length > 0 ? (
              <View style={styles.serviceGrid}>
                {marketplaceServices.map((service) => (
                  <View key={service.id} style={styles.serviceCard}>
                    <View style={styles.serviceMark}><Text style={styles.serviceMarkText}>{String(service.category || "S").slice(0, 2).toUpperCase()}</Text></View>
                    <Text style={styles.serviceTitle}>{service.name}</Text>
                    <Text style={styles.serviceDetail}>{service.category} · {service.business_name}</Text>
                    {!!service.description && <Text style={styles.serviceDetail} numberOfLines={2}>{service.description}</Text>}
                    <Text style={styles.servicePrice}>{formatNaira(Number(service.price_kobo || 0) / 100)}</Text>
                    <Pressable style={styles.orderButton} disabled={orderWorking === service.id} onPress={() => placeCustomerOrder(service)}>
                      {orderWorking === service.id ? <ActivityIndicator color={palette.buttonText} /> : <Text style={styles.orderButtonText}>PLACE ORDER</Text>}
                    </Pressable>
                  </View>
                ))}
              </View>
            ) : (
              <View style={styles.emptyServices}>
                <Text style={styles.serviceTitle}>No approved services yet</Text>
                <Text style={styles.serviceDetail}>When a vendor adds a service and FAME approves it, it will appear here automatically.</Text>
              </View>
            )}
            <View style={[styles.sectionHeading, { marginTop: 26 }]}>
              <Text style={styles.sectionTitle}>My Orders</Text>
              <Text style={styles.sectionHint}>Orders and payment status from your FAME account</Text>
            </View>
            {customerOrders.length === 0 ? (
              <View style={styles.emptyServices}><Text style={styles.serviceDetail}>Your orders will appear here after you place one.</Text></View>
            ) : customerOrders.map((order) => (
              <View key={order.id} style={styles.orderCard}>
                <Text style={styles.serviceTitle}>{order.service_name || "FAME service"}</Text>
                <Text style={styles.serviceDetail}>{order.business_name || "FAME vendor"} · {formatNaira(Number(order.total_amount_kobo || 0) / 100)}</Text>
                <Text style={styles.orderStatus}>Order: {String(order.status || "unknown").replaceAll("_", " ").toUpperCase()}</Text>
                <Text style={styles.serviceDetail}>Payment: {String(order.payment_status || (order.status === "pending_payment" ? "unpaid" : "not available")).toUpperCase()}</Text>
                {order.status === "pending_payment" && (
                  <Pressable style={styles.orderButton} disabled={orderWorking === order.id} onPress={() => payCustomerOrder(order)}>
                    {orderWorking === order.id ? <ActivityIndicator color={palette.buttonText} /> : <Text style={styles.orderButtonText}>PAY FROM WALLET</Text>}
                  </Pressable>
                )}
              </View>
            ))}
          </>
        )}

        <View style={styles.connectionCard}>
          <View style={styles.connectionCopy}>
            <Text style={styles.connectionTitle}>Platform connection</Text>
            <Text style={styles.connectionBody}>
              {connection === "online" ? "FAME services are reachable" : connection === "offline" ? "Could not reach FAME services" : connection === "checking" ? "Checking FAME services…" : "Your account is signed in"}
            </Text>
          </View>
          <Pressable style={styles.checkButton} onPress={checkConnection} disabled={connection === "checking"}>
            {connection === "checking" ? <ActivityIndicator color={palette.gold} /> : <Text style={styles.checkButtonText}>CHECK</Text>}
          </Pressable>
        </View>

        <View style={styles.nextStepCard}>
          <Text style={styles.connectionTitle}>FAME mobile account</Text>
          <Text style={styles.connectionBody}>Your FAME website account is shared with this app. Customer wallet deposits are started through Flutterwave and credited only after server-side payment verification.</Text>
        </View>

        <Pressable style={styles.websiteButton} onPress={openWebsite}>
          <Text style={styles.websiteButtonText}>OPEN FAME WEBSITE</Text>
        </Pressable>

        <View style={styles.footer}>
          <Text style={styles.footerBrand}>♛ FAME</Text>
          <Text style={styles.footerText}>EXCELLENCE WITHOUT LIMITS.</Text>
        </View>
      </ScrollView>
    </View>
  );
}

const DARK_COLORS = {
  purple: "#54208B", gold: "#D4AF37", background: "#080808", panel: "#17121E",
  muted: "#BDB5C8", text: "#FFFFFF", input: "#0D0A11", border: "#403449",
  heroText: "#F0EAF5", buttonText: "#080808", secondaryPanel: "#130F18",
};
const LIGHT_COLORS = {
  purple: "#54208B", gold: "#A77C12", background: "#F7F5FA", panel: "#FFFFFF",
  muted: "#655D70", text: "#21182B", input: "#FFFFFF", border: "#DED5E8",
  heroText: "#F0EAF5", buttonText: "#080808", secondaryPanel: "#F0EBF5",
};
function createStyles(COLORS: typeof DARK_COLORS) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: COLORS.background },
    loadingScreen: { flex: 1, backgroundColor: COLORS.background, alignItems: "center", justifyContent: "center" },
    authContent: { flexGrow: 1, justifyContent: "center", padding: 22, paddingTop: (StatusBar.currentHeight || 0) + 28, paddingBottom: 36 },
    content: { paddingHorizontal: 20, paddingTop: (StatusBar.currentHeight || 0) + 18, paddingBottom: 34 },
    header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 20 },
    brand: { color: COLORS.gold, fontSize: 29, fontWeight: "900", letterSpacing: 2 },
    crown: { color: COLORS.gold },
    tagline: { color: COLORS.muted, fontSize: 9, letterSpacing: 2, marginTop: 3 },
    themeSection: { marginTop: 18, marginBottom: 10 },
    themeLabel: { color: COLORS.muted, fontSize: 9, fontWeight: "900", letterSpacing: 1.4, marginBottom: 8 },
    themePicker: { flexDirection: "row", backgroundColor: COLORS.panel, borderColor: COLORS.border, borderWidth: 1, borderRadius: 9, padding: 4, gap: 4 },
    themeOption: { flex: 1, minHeight: 36, alignItems: "center", justifyContent: "center", borderRadius: 6, paddingHorizontal: 4 },
    themeOptionSelected: { backgroundColor: COLORS.purple },
    themeOptionText: { color: COLORS.muted, fontSize: 11, fontWeight: "700" },
    themeOptionTextSelected: { color: "#FFFFFF" },
    authCard: { backgroundColor: COLORS.panel, borderRadius: 16, borderWidth: 1, borderColor: COLORS.border, padding: 21, marginTop: 18 },
    eyebrow: { color: COLORS.gold, fontSize: 10, fontWeight: "800", letterSpacing: 2, marginBottom: 11 },
    authTitle: { color: COLORS.text, fontSize: 25, fontWeight: "900" },
    authBody: { color: COLORS.muted, fontSize: 13, lineHeight: 20, marginTop: 9, marginBottom: 22 },
    fieldLabel: { color: COLORS.gold, fontSize: 10, fontWeight: "800", letterSpacing: 1, marginBottom: 8, marginTop: 13 },
    input: { backgroundColor: COLORS.input, borderWidth: 1, borderColor: COLORS.border, borderRadius: 8, color: COLORS.text, paddingHorizontal: 13, paddingVertical: 13, fontSize: 14 },
    errorText: { color: "#D04444", fontSize: 12, lineHeight: 18, marginTop: 12 },
    primaryButton: { minHeight: 48, alignItems: "center", justifyContent: "center", backgroundColor: COLORS.gold, borderRadius: 8, marginTop: 22, padding: 13 },
    primaryButtonText: { color: COLORS.buttonText, fontSize: 11, fontWeight: "900", letterSpacing: 1 },
    websiteButton: { minHeight: 44, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: COLORS.gold, borderRadius: 8, marginTop: 12, padding: 12 },
    websiteButtonText: { color: COLORS.gold, fontSize: 10, fontWeight: "800", letterSpacing: 0.5, textAlign: "center" },
    secureNote: { color: COLORS.muted, fontSize: 10, textAlign: "center", marginTop: 18 },
    signOutButton: { borderWidth: 1, borderColor: COLORS.gold, borderRadius: 7, paddingHorizontal: 12, paddingVertical: 9 },
    signOutText: { color: COLORS.gold, fontSize: 10, fontWeight: "800", letterSpacing: 1 },
    statsCard: { backgroundColor: COLORS.panel, borderWidth: 1, borderColor: COLORS.border, borderRadius: 13, padding: 17, marginBottom: 24 },
    statsLabel: { color: COLORS.gold, fontSize: 10, fontWeight: "900", letterSpacing: 1.5 },
    statsValue: { color: COLORS.text, fontSize: 27, fontWeight: "900", marginTop: 8 },
    statsHint: { color: COLORS.muted, fontSize: 11, marginTop: 7 },
    metricGrid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 14, marginTop: 15 },
    metric: { width: "48%" },
    metricLabel: { color: COLORS.muted, fontSize: 9, fontWeight: "800", letterSpacing: 0.6 },
    metricValue: { color: COLORS.text, fontSize: 16, fontWeight: "800", marginTop: 5 },
    dashboardMessage: { color: COLORS.muted, fontSize: 11, lineHeight: 17, marginBottom: 15 },
    hero: { backgroundColor: COLORS.purple, borderRadius: 18, padding: 22, borderWidth: 1, borderColor: COLORS.gold, marginBottom: 25 },
    heroTitle: { color: "#FFFFFF", fontSize: 29, lineHeight: 36, fontWeight: "900" },
    heroBody: { color: COLORS.heroText, fontSize: 13, marginTop: 8 },
    accountPill: { alignSelf: "flex-start", backgroundColor: "#35175B", borderRadius: 20, borderWidth: 1, borderColor: COLORS.gold, paddingHorizontal: 11, paddingVertical: 6, marginTop: 15 },
    accountPillText: { color: "#F1DFA5", fontSize: 9, fontWeight: "900", letterSpacing: 1 },
    sectionHeading: { marginBottom: 14 },
    sectionTitle: { color: COLORS.text, fontSize: 20, fontWeight: "800" },
    sectionHint: { color: COLORS.muted, fontSize: 12, marginTop: 4 },
    serviceGrid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 11 },
    serviceCard: { width: "48%", minHeight: 135, backgroundColor: COLORS.panel, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, padding: 14 },
    serviceMark: { width: 31, height: 31, borderRadius: 9, backgroundColor: COLORS.purple, borderWidth: 1, borderColor: COLORS.gold, alignItems: "center", justifyContent: "center", marginBottom: 12 },
    serviceMarkText: { color: "#F1DFA5", fontSize: 12, fontWeight: "900" },
    serviceTitle: { color: COLORS.text, fontSize: 14, fontWeight: "800" },
    serviceDetail: { color: COLORS.muted, fontSize: 11, lineHeight: 16, marginTop: 5 },
    servicePrice: { color: COLORS.gold, fontSize: 15, fontWeight: "900", marginTop: 10 },
    orderButton: { marginTop: 12, minHeight: 38, borderRadius: 8, backgroundColor: COLORS.purple, borderWidth: 1, borderColor: COLORS.gold, alignItems: "center", justifyContent: "center", paddingHorizontal: 10 },
    orderButtonText: { color: "#FFFFFF", fontSize: 10, fontWeight: "900", letterSpacing: 0.7 },
    orderCard: { backgroundColor: COLORS.panel, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, padding: 14, marginBottom: 10 },
    pendingFunding: { marginTop: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: COLORS.border },
    orderStatus: { color: COLORS.gold, fontSize: 10, fontWeight: "900", marginTop: 8 },
    emptyServices: { backgroundColor: COLORS.panel, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, padding: 16 },
    connectionCard: { marginTop: 24, padding: 15, borderRadius: 12, backgroundColor: COLORS.secondaryPanel, borderWidth: 1, borderColor: COLORS.border, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 },
    connectionCopy: { flex: 1 },
    connectionTitle: { color: COLORS.gold, fontSize: 13, fontWeight: "800" },
    connectionBody: { color: COLORS.muted, fontSize: 11, lineHeight: 17, marginTop: 5 },
    checkButton: { minWidth: 75, minHeight: 38, borderRadius: 7, borderWidth: 1, borderColor: COLORS.gold, alignItems: "center", justifyContent: "center", paddingHorizontal: 12 },
    checkButtonText: { color: COLORS.gold, fontSize: 10, fontWeight: "900", letterSpacing: 1 },
    nextStepCard: { marginTop: 12, padding: 15, borderRadius: 12, backgroundColor: COLORS.panel, borderWidth: 1, borderColor: COLORS.border },
    footer: { alignItems: "center", marginTop: 34, paddingTop: 22, borderTopWidth: 1, borderTopColor: COLORS.border },
    footerBrand: { color: COLORS.gold, fontSize: 20, fontWeight: "900", letterSpacing: 2 },
    footerText: { color: COLORS.gold, fontSize: 9, letterSpacing: 2, marginTop: 5 },
    pressed: { opacity: 0.75 },
    disabled: { opacity: 0.5 },
  });
}
