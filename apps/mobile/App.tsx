import { useEffect, useState } from "react";
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from "react-native";
import * as ImageManipulator from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { CameraView, useCameraPermissions } from "expo-camera";
import NetInfo from "@react-native-community/netinfo";
import * as SecureStore from "expo-secure-store";
import { hasPermission } from "@sigma/shared";
import type { Anomaly, UserRole, WorkOrder } from "@sigma/shared";
import type { AuthResponse } from "@sigma/api-client";
import { api } from "./src/api";
import {
  offlineRepository,
  type CachedCatalogAsset,
  type PendingItem
} from "./src/offline/repository";

type Screen = "assets" | "report" | "orders" | "order-detail" | "pending";
type AssetRow = CachedCatalogAsset & {
  asset_code: string;
  marca?: string;
  modelo?: string;
};

const roleNames: Record<UserRole, string> = {
  TECNICO: "Técnico",
  SUPERVISOR: "Supervisor",
  BODEGA: "Bodega",
  GERENCIA: "Gerencia"
};

function toAssetRow(asset: CachedCatalogAsset): AssetRow {
  return { ...asset, asset_code: asset.codigo };
}

function assetDisplayName(assetId: string, assets: AssetRow[]): string {
  const asset = assets.find((item) => item.id === assetId);
  return asset ? `${asset.codigo} - ${asset.nombre}` : "Activo no disponible";
}
const colors = {
  background: "#111b22",
  surface: "#1d2b34",
  elevated: "#293a43",
  text: "#f4f6f1",
  muted: "#a8b5b7",
  lime: "#c5e85b",
  amber: "#f4b740",
  red: "#e56e54",
  blue: "#82c5df",
  border: "#40515a"
};

export default function App() {
  const [session, setSession] = useState<AuthResponse["user"] | null>(null);
  const [screen, setScreen] = useState<Screen>("assets");
  const [tenantIdInput, setTenantIdInput] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [assets, setAssets] = useState<AssetRow[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [pendingItems, setPendingItems] = useState<PendingItem[]>([]);
  const [orders, setOrders] = useState<WorkOrder[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [closingNote, setClosingNote] = useState("");
  const [selectedAsset, setSelectedAsset] = useState<AssetRow | null>(null);
  const [description, setDescription] = useState("");
  const [severity, setSeverity] = useState<Anomaly["severity"]>("MEDIA");
  const [photoUri, setPhotoUri] = useState("");
  const [online, setOnline] = useState<boolean | null>(null);
  const [scanning, setScanning] = useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [copilotAnswer, setCopilotAnswer] = useState("");
  const [copilotPrompt, setCopilotPrompt] = useState("");
  const [syncMode, setSyncMode] = useState<"powersync" | "storage">("storage");

  const canCreateAnomaly = session
    ? hasPermission(session.role, "anomalies", "create")
    : false;

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      setOnline(Boolean(state.isConnected && state.isInternetReachable !== false));
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!session) return;
    if (online) {
      void offlineRepository.syncPending(api, session.tenant_id).then(async () => {
        const items = await offlineRepository.getPendingItems(session.tenant_id);
        setPendingItems(items);
        setPendingCount(items.length);
      }).catch((error: unknown) => {
        console.warn("No se pudo sincronizar la cola offline", error);
      });
      void refreshStorageCache(session.tenant_id, session.userId);
    }
  }, [session, online, syncMode]);

  useEffect(() => {
    let active = true;
    async function restoreSession() {
      const token = await readSessionValue("sigma.jwt");
      const rawUser = await readSessionValue("sigma.user");
      if (!token || !rawUser) return;
      try {
        const user = JSON.parse(rawUser) as AuthResponse["user"];
        api.setToken(token);
        const mode = await offlineRepository.initialize(api, user.tenant_id);
        const cachedAssets = await offlineRepository.getCachedAssets(user.tenant_id);
        if (active) setAssets(cachedAssets.map(toAssetRow));
        if (active) setSyncMode(mode);
        if (active) setSession(user);
      } catch (error) {
        console.error("No se pudo restaurar sesión móvil", error);
      }
    }
    void restoreSession();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!session) return;
    return offlineRepository.subscribe(
      session.tenant_id,
      session.userId,
      (data) => setAssets(data.map(toAssetRow)),
      setOrders,
      setPendingCount,
      setPendingItems
    );
  }, [session, syncMode]);

  async function refreshStorageCache(tenantId: string, userId: string): Promise<void> {
    const [assetsResult, ordersResult] = await Promise.allSettled([
      api.listAssets(),
      api.listWorkOrders()
    ]);
    if (assetsResult.status === "fulfilled") {
      const assetList = assetsResult.value;
      try {
        await offlineRepository.cacheAssets(tenantId, assetList);
        setAssets(assetList.map((asset) => ({
          id: asset.id,
          codigo: asset.codigo ?? asset.asset_code,
          asset_code: asset.codigo ?? asset.asset_code,
          nombre: asset.nombre,
          qr_code: asset.qr_code,
          marca: asset.marca,
          modelo: asset.modelo
        })));
      } catch (error) {
        console.warn("No se pudo guardar el catálogo offline", error);
      }
    } else {
      console.warn("No se pudo actualizar el catálogo offline", assetsResult.reason);
    }
    if (ordersResult.status === "fulfilled") {
      const workOrderList = ordersResult.value;
      try {
        await offlineRepository.cacheWorkOrders(tenantId, workOrderList);
        setOrders(workOrderList.filter((order) => order.assigned_to === userId));
      } catch (error) {
        console.warn("No se pudo guardar el caché de órdenes", error);
      }
    } else {
      console.warn("No se pudo actualizar el caché de órdenes", ordersResult.reason);
    }
  }

  async function login() {
    setBusy(true);
    try {
      const result = await api.login({
        tenant_id: tenantIdInput.trim(),
        email: email.trim(),
        password
      });
      await writeSessionValue("sigma.jwt", result.token);
      await writeSessionValue("sigma.user", JSON.stringify(result.user));
      const mode = await offlineRepository.initialize(api, result.user.tenant_id);
      setSyncMode(mode);
      setSession(result.user);
      const [cachedAssets, cachedOrders] = await Promise.all([
        offlineRepository.getCachedAssets(result.user.tenant_id),
        offlineRepository.getCachedWorkOrders(result.user.tenant_id)
      ]);
      setAssets(cachedAssets.map(toAssetRow));
      if (mode === "storage") {
        setOrders(cachedOrders.filter((order) => order.assigned_to === result.user.userId));
      }
      if (online) await refreshStorageCache(result.user.tenant_id, result.user.userId);
    } catch (error) {
      Alert.alert("No se pudo iniciar sesión", messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    api.setToken(null);
    await deleteSessionValue("sigma.jwt");
    await deleteSessionValue("sigma.user");
    setSession(null);
    setScreen("assets");
    setAssets([]);
    setPendingCount(0);
    setPendingItems([]);
    setOrders([]);
    setSelectedOrderId(null);
    setClosingNote("");
    setSelectedAsset(null);
    setDescription("");
    setSeverity("MEDIA");
    setPhotoUri("");
    setScanning(false);
    setCopilotPrompt("");
    setCopilotAnswer("");
  }

  async function attachPhoto() {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert("Permiso requerido", "Permite acceso a fotos para adjuntar evidencia.");
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      quality: 0.8
    });
    if (result.canceled || !result.assets[0]) return;
    const compressed = await ImageManipulator.manipulateAsync(
      result.assets[0].uri,
      [{ resize: { width: 1400 } }],
      { compress: 0.65, format: ImageManipulator.SaveFormat.JPEG }
    );
    setPhotoUri(compressed.uri);
  }

  async function saveAnomaly() {
    if (
      !session ||
      !canCreateAnomaly ||
      !selectedAsset ||
      !description.trim()
    ) return;
    const mutationId = createMutationId();
    const createdAt = new Date().toISOString();
    setBusy(true);
    try {
      await offlineRepository.saveAnomaly({
        id: mutationId,
        tenant_id: session.tenant_id,
        reported_by: session.userId,
        asset_id: selectedAsset.id,
        description: description.trim(),
        severity,
        client_mutation_id: mutationId,
        created_at: createdAt,
        photo_uri: photoUri || undefined
      });
      if (online && syncMode === "storage") {
        await offlineRepository.syncPending(api, session.tenant_id);
      }
      const items = await offlineRepository.getPendingItems(session.tenant_id);
      setPendingItems(items);
      setPendingCount(items.length);
      setDescription("");
      setPhotoUri("");
      Alert.alert(
        "Reporte guardado",
        items.length === 0
          ? "El reporte se guardó y sincronizó correctamente."
          : online && syncMode === "powersync"
            ? "El reporte quedó guardado localmente y se enviará mediante PowerSync."
            : "El reporte quedó guardado localmente y se enviará al recuperar la conexión."
      );
    } catch (error) {
      Alert.alert("No se pudo guardar el reporte", messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  async function askCopilot() {
    if (!copilotPrompt.trim()) return;
    try {
      const response = await api.copilot({
        prompt: copilotPrompt,
        contextoActivo: selectedAsset
      });
      setCopilotAnswer(response.response);
      setCopilotPrompt("");
    } catch (error) {
      setCopilotAnswer(messageOf(error));
    }
  }

  async function synchronizeNow() {
    if (!session) return;
    if (!online) {
      Alert.alert("Sin conexión", "Conéctate a internet para sincronizar los reportes pendientes.");
      return;
    }
    setSyncing(true);
    try {
      await offlineRepository.synchronizeNow(api, session.tenant_id);
      await refreshStorageCache(session.tenant_id, session.userId);
      const items = await offlineRepository.getPendingItems(session.tenant_id);
      setPendingItems(items);
      setPendingCount(items.length);
      Alert.alert(
        syncMode === "powersync" ? "Sincronización solicitada" : "Sincronización finalizada",
        syncMode === "powersync"
          ? "PowerSync recibió la solicitud. La bandeja se actualizará conforme avance la sincronización."
          : items.length === 0
            ? "Todos los cambios pendientes se sincronizaron."
            : `Quedan ${items.length} elemento${items.length === 1 ? "" : "s"} pendiente${items.length === 1 ? "" : "s"}. Puedes volver a intentarlo.`
      );
    } catch (error) {
      Alert.alert("No se pudo sincronizar", messageOf(error));
    } finally {
      setSyncing(false);
    }
  }

  function onQrScanned(data: string) {
    if (!canCreateAnomaly) {
      setScanning(false);
      Alert.alert(
        "Acceso restringido",
        "Tu rol no tiene permiso para crear reportes de anomalías."
      );
      return;
    }
    const found = assets.find(
      (asset) => asset.qr_code === data || asset.asset_code === data
    );
    setScanning(false);
    if (found) {
      setSelectedAsset(found);
      setScreen("report");
    } else {
      Alert.alert("Activo no encontrado", "El QR no coincide con los activos disponibles offline.");
    }
  }

  async function advanceWorkOrder(order: WorkOrder) {
    if (
      !session ||
      !hasPermission(session.role, "workOrders", "update") ||
      order.assigned_to !== session.userId
    ) return;
    const status = order.status === "ASIGNADA" ? "EN_PROGRESO" : "CERRADA";
    const note = closingNote.trim();
    if (status === "CERRADA" && !note) {
      Alert.alert("Nota requerida", "Agrega una nota breve para cerrar la orden.");
      return;
    }
    setBusy(true);
    try {
      const updated = await offlineRepository.updateAssignedWorkOrder(
        order,
        session.tenant_id,
        session.userId,
        {
          status,
          ...(status === "CERRADA" ? { closing_note: note } : {})
        }
      );
      setOrders((current) =>
        current.map((item) => (item.id === updated.id ? updated : item))
      );
      if (online && syncMode === "storage") {
        await offlineRepository.syncPending(api, session.tenant_id);
      }
      const items = await offlineRepository.getPendingItems(session.tenant_id);
      setPendingItems(items);
      setPendingCount(items.length);
      setClosingNote("");
      if (
        syncMode === "storage" &&
        online &&
        items.some((item) => item.kind === "work_order" && item.id === order.id)
      ) {
        Alert.alert(
          "Actualización pendiente",
          "El cambio quedó guardado en el dispositivo y se reintentará al recuperar la conexión."
        );
      } else {
        Alert.alert(
          "Orden actualizada",
          status === "CERRADA"
            ? "La orden quedó completada."
            : "La orden quedó en progreso."
        );
      }
    } catch (error) {
      Alert.alert("No se pudo actualizar la orden", messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  if (!session) {
    return (
      <SafeAreaView style={styles.safe}>
        <StatusBar barStyle="light-content" />
        <KeyboardAvoidingView style={styles.loginPage} behavior={Platform.OS === "ios" ? "padding" : undefined}>
          <View style={styles.logoBox}><Text style={styles.logo}>Σ</Text></View>
          <Text style={styles.eyebrow}>OPERACIONES EN TERRENO</Text>
          <Text style={styles.title}>SIGMA Terreno</Text>
          <Text style={styles.muted}>Ingresa para sincronizar activos y reportes.</Text>
          <TextInput style={styles.input} placeholder="Tenant ID" placeholderTextColor={colors.muted} value={tenantIdInput} onChangeText={setTenantIdInput} autoCapitalize="none" />
          <TextInput style={styles.input} placeholder="Correo" placeholderTextColor={colors.muted} value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" />
          <TextInput style={styles.input} placeholder="Contraseña" placeholderTextColor={colors.muted} value={password} onChangeText={setPassword} secureTextEntry />
          <TouchButton title={busy ? "Conectando…" : "Iniciar sesión"} onPress={() => void login()} disabled={busy || !tenantIdInput || !email || !password} />
          <Text style={styles.loginHint}>Los reportes pueden guardarse sin conexión.</Text>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="light-content" />
      {scanning ? (
        <View style={styles.scannerPage}>
          {cameraPermission?.granted ? (
            <CameraView
              style={StyleSheet.absoluteFill}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => onQrScanned(data)}
            />
          ) : (
            <Text style={styles.muted}>Se necesita permiso de cámara para escanear.</Text>
          )}
          <View style={styles.scannerOverlay}><Text style={styles.scannerTitle}>Escanea el QR del activo</Text><View style={styles.scanTarget} /><TouchButton title="Cancelar" onPress={() => setScanning(false)} /></View>
        </View>
      ) : (
        <>
          <View style={styles.header}>
            <View><Text style={styles.headerTitle}>SIGMA <Text style={styles.headerSub}>TERRENO</Text></Text><Text style={styles.headerUser}>{session.nombre} · {roleNames[session.role]}</Text><Text style={styles.headerTenant}>Organización · {session.tenant_id}</Text></View>
            <View style={[styles.networkBadge, online ? styles.online : styles.offline]}><View style={[styles.networkDot, online ? styles.onlineDot : styles.offlineDot]} /><Text style={styles.networkText}>{syncMode === "powersync" ? "POWERSYNC" : online ? "ONLINE · COLA LOCAL" : "OFFLINE"}</Text></View>
          </View>
          <View style={styles.tabs}>
            <TabButton label="Activos / QR" active={screen === "assets"} onPress={() => setScreen("assets")} />
            {canCreateAnomaly && <TabButton label="Reportar" active={screen === "report"} onPress={() => setScreen("report")} />}
            <TabButton label="Mis OTs" active={screen === "orders"} onPress={() => setScreen("orders")} />
            <TabButton label={`Pendientes (${pendingCount})`} active={screen === "pending"} onPress={() => setScreen("pending")} />
          </View>
          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {screen === "assets" && (
              <>
                <View style={styles.sectionTitleRow}><View><Text style={styles.eyebrow}>CATÁLOGO DESCARGADO</Text><Text style={styles.sectionTitle}>Activos industriales</Text></View><Text style={styles.countBadge}>{assets.length}</Text></View>
                {canCreateAnomaly && <TouchButton title="Escanear código QR" onPress={async () => { if (!cameraPermission?.granted) { const result = await requestCameraPermission(); if (!result.granted) { Alert.alert("Permiso de cámara denegado", "Puedes elegir el activo manualmente desde el catálogo."); return; } } setScanning(true); }} />}
                <Text style={styles.helper}>{canCreateAnomaly ? "Selecciona un activo sincronizado para reportar una anomalía." : "Catálogo de activos disponible en modo de consulta para tu rol."}</Text>
                {pendingCount > 0 && <Text style={styles.queueBadge}>COLA OFFLINE · {pendingCount} pendiente{pendingCount === 1 ? "" : "s"}</Text>}
                <FlatList
                  data={assets}
                  keyExtractor={(item) => item.id}
                  scrollEnabled={false}
                  ListEmptyComponent={<EmptyState text="No hay activos locales. Conéctate para descargar el catálogo." />}
                  renderItem={({ item }) => <TouchableOpacity style={styles.assetCard} disabled={!canCreateAnomaly} onPress={() => { if (!canCreateAnomaly) return; setSelectedAsset(item); setScreen("report"); }}><View style={styles.assetIcon}><Text style={styles.assetIconText}>⌁</Text></View><View style={styles.assetText}><Text style={styles.assetCode}>{item.codigo} - {item.nombre}</Text><Text style={styles.assetMeta}>{[item.marca, item.modelo].filter(Boolean).join(" · ")}</Text></View>{canCreateAnomaly && <Text style={styles.chevron}>›</Text>}</TouchableOpacity>}
                />
              </>
            )}
            {screen === "report" && !canCreateAnomaly && <EmptyState text="Tu rol no tiene permiso para crear reportes de anomalías." />}
            {screen === "report" && canCreateAnomaly && (
              <>
                <Text style={styles.eyebrow}>HU-02 · CAPTURA OFFLINE-FIRST</Text>
                <Text style={styles.sectionTitle}>Reportar anomalía</Text>
                <Text style={styles.helper}>El registro se guarda primero en el dispositivo y se sincroniza cuando hay conexión.</Text>
                <Text style={styles.label}>Activo</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.assetChoices}>
                  {assets.map((asset) => <TouchableOpacity key={asset.id} style={[styles.assetChoice, selectedAsset?.id === asset.id && styles.assetChoiceSelected]} onPress={() => setSelectedAsset(asset)}><Text style={[styles.choiceTitle, selectedAsset?.id === asset.id && styles.choiceTitleSelected]}>{asset.codigo} - {asset.nombre}</Text></TouchableOpacity>)}
                </ScrollView>
                {!assets.length && <EmptyState text="No hay activos sincronizados; el reporte requiere seleccionar un activo válido." />}
                <Text style={styles.label}>Descripción de la falla</Text>
                <TextInput style={[styles.input, styles.descriptionInput]} value={description} onChangeText={setDescription} placeholder="Describe qué observaste…" placeholderTextColor={colors.muted} multiline textAlignVertical="top" />
                <Text style={styles.label}>Severidad</Text>
                <View style={styles.severityChoices}>{(["BAJA", "MEDIA", "ALTA", "CRITICA"] as const).map((value) => <TouchableOpacity key={value} style={[styles.severityChoice, severity === value && styles.severitySelected, { borderColor: severityColor(value) }]} onPress={() => setSeverity(value)}><Text style={[styles.severityText, { color: severityColor(value) }]}>{value}</Text></TouchableOpacity>)}</View>
                <TouchableOpacity style={styles.photoButton} onPress={() => void attachPhoto()}><Text style={styles.photoIcon}>＋</Text><View><Text style={styles.photoTitle}>{photoUri ? "Evidencia adjunta" : "Adjuntar fotografía"}</Text><Text style={styles.photoSubtitle}>{photoUri ? "Imagen comprimida y guardada localmente" : "Se comprime para uso industrial offline"}</Text></View></TouchableOpacity>
                {canCreateAnomaly && <TouchButton title={busy ? "Guardando en el dispositivo…" : "Guardar reporte"} onPress={() => void saveAnomaly()} disabled={busy || !selectedAsset || !description.trim()} />}
              </>
            )}
            {screen === "orders" && (
              <>
                <Text style={styles.eyebrow}>TRABAJO ASIGNADO</Text><Text style={styles.sectionTitle}>Mis órdenes de trabajo</Text>
                <FlatList data={orders} keyExtractor={(item) => item.id} scrollEnabled={false} ListEmptyComponent={<EmptyState text="No hay órdenes asignadas en este dispositivo." />} renderItem={({ item }) => <TouchableOpacity style={styles.orderCard} onPress={() => { setSelectedOrderId(item.id); setClosingNote(item.closing_note ?? ""); setScreen("order-detail"); }}><View style={styles.orderTop}><Text style={styles.orderAsset}>{assetDisplayName(item.asset_id, assets)}</Text><Text style={[styles.orderPriority, { color: severityColor(item.priority) }]}>{item.priority}</Text></View><Text style={styles.orderTitle}>{item.title}</Text><Text style={styles.orderDescription}>{item.description}</Text><Text style={styles.orderStatus}>{workOrderStatusLabel(item.status)}</Text></TouchableOpacity>} />
              </>
            )}
            {screen === "order-detail" && (() => {
              const order = orders.find((item) => item.id === selectedOrderId);
              if (!order) return <EmptyState text="La orden ya no está disponible en este dispositivo." />;
              const canAdvance = session.role === "TECNICO" && order.assigned_to === session.userId && (order.status === "ASIGNADA" || order.status === "EN_PROGRESO");
              return (
                <>
                  <TouchableOpacity style={styles.backButton} onPress={() => setScreen("orders")}><Text style={styles.quickCopilotText}>‹ Volver a Mis OTs</Text></TouchableOpacity>
                  <Text style={styles.eyebrow}>DETALLE DE ORDEN ASIGNADA</Text>
                  <Text style={styles.sectionTitle}>{order.title}</Text>
                  <Text style={styles.orderAsset}>{assetDisplayName(order.asset_id, assets)}</Text>
                  <Text style={styles.orderDescription}>{order.description}</Text>
                  <Text style={styles.orderStatus}>Estado: {workOrderStatusLabel(order.status)}</Text>
                  {order.status === "CERRADA" && !!order.closing_note && <Text style={styles.orderDescription}>Nota de cierre: {order.closing_note}</Text>}
                  {canAdvance && order.status === "EN_PROGRESO" && <>
                    <Text style={styles.label}>Nota breve de cierre</Text>
                    <TextInput style={[styles.input, styles.descriptionInput]} value={closingNote} onChangeText={setClosingNote} placeholder="Trabajo realizado y resultado…" placeholderTextColor={colors.muted} maxLength={500} multiline textAlignVertical="top" />
                  </>}
                  {canAdvance && <TouchButton title={busy ? "Guardando…" : order.status === "ASIGNADA" ? "Iniciar trabajo" : "Completar orden"} onPress={() => void advanceWorkOrder(order)} disabled={busy || (order.status === "EN_PROGRESO" && !closingNote.trim())} />}
                </>
              );
            })()}
            {screen === "pending" && (
              <>
                <View style={styles.sectionTitleRow}><View><Text style={styles.eyebrow}>SINCRONIZACIÓN OFFLINE</Text><Text style={styles.sectionTitle}>Bandeja de pendientes</Text></View><Text style={styles.countBadge}>{pendingCount}</Text></View>
                <Text style={styles.helper}>Reportes y cambios guardados en este dispositivo que todavía no se han sincronizado.</Text>
                <TouchButton title={syncing ? "Sincronizando…" : "Sincronizar ahora"} onPress={() => void synchronizeNow()} disabled={syncing || !online || pendingCount === 0} />
                {!online && <Text style={styles.syncHint}>Necesitas conexión a internet para sincronizar.</Text>}
                {pendingItems.length === 0 ? <EmptyState text="No hay elementos pendientes." /> : pendingItems.map((item) => {
                  return <View style={styles.pendingCard} key={`${item.kind}-${item.id}`}><View style={styles.orderTop}><Text style={styles.orderAsset}>{assetDisplayName(item.asset_id, assets)}</Text><Text style={[styles.orderPriority, { color: item.kind === "report" ? severityColor(item.severity) : colors.amber }]}>{item.kind === "report" ? item.severity : `OT · ${workOrderStatusLabel(item.status)}`}</Text></View>{item.kind === "report" ? <Text style={styles.orderDescription}>{item.description}</Text> : <><Text style={styles.orderTitle}>{item.title}</Text>{!!item.closing_note && <Text style={styles.orderDescription}>Nota de cierre: {item.closing_note}</Text>}</>}<Text style={styles.pendingDate}>Guardado {new Date(item.created_at).toLocaleString("es-CL")}</Text></View>;
                })}
              </>
            )}
            <View style={styles.copilotCard}><Text style={styles.eyebrow}>ASISTENTE DE TERRENO</Text><Text style={styles.copilotHeading}>SIGMA Copilot</Text><Text style={styles.helper}>Diagnóstico técnico adaptado a tu rol.</Text><TextInput style={styles.input} value={copilotPrompt} onChangeText={setCopilotPrompt} placeholder="Pregunta sobre este activo…" placeholderTextColor={colors.muted} /><TouchButton title="Consultar asistente" onPress={() => void askCopilot()} disabled={!copilotPrompt.trim()} />{!!copilotAnswer && <Text style={styles.copilotAnswer}>{copilotAnswer}</Text>}</View>
            <TouchableOpacity style={styles.logout} onPress={() => void logout()}><Text style={styles.logoutText}>Cerrar sesión</Text></TouchableOpacity>
          </ScrollView>
        </>
      )}
    </SafeAreaView>
  );
}

function TouchButton({ title, onPress, disabled = false }: { title: string; onPress: () => void; disabled?: boolean }) {
  return <TouchableOpacity accessibilityRole="button" activeOpacity={0.8} style={[styles.touchButton, disabled && styles.buttonDisabled]} onPress={onPress} disabled={disabled}><Text style={styles.touchButtonText}>{title}</Text></TouchableOpacity>;
}

function TabButton({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return <TouchableOpacity accessibilityRole="tab" accessibilityState={{ selected: active }} style={[styles.tab, active && styles.tabActive]} onPress={onPress}><Text style={[styles.tabText, active && styles.tabTextActive]}>{label}</Text></TouchableOpacity>;
}

function EmptyState({ text }: { text: string }) {
  return <View style={styles.emptyState}><Text style={styles.emptyText}>{text}</Text></View>;
}

function createMutationId(): string {
  const random = globalThis.crypto?.randomUUID?.();
  return random ?? `sigma-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function severityColor(value: string): string {
  if (value === "ALTA" || value === "CRITICA") return colors.red;
  if (value === "MEDIA") return colors.amber;
  return colors.blue;
}

function workOrderStatusLabel(status: WorkOrder["status"]): string {
  if (status === "CERRADA") return "Completada";
  return status.replaceAll("_", " ").toLocaleLowerCase("es-CL");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Error inesperado";
}

async function readSessionValue(key: string): Promise<string | null> {
  if (Platform.OS === "web") {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  }
  return SecureStore.getItemAsync(key);
}

async function writeSessionValue(key: string, value: string): Promise<void> {
  if (Platform.OS === "web") {
    if (typeof localStorage === "undefined") {
      throw new Error("localStorage no está disponible");
    }
    localStorage.setItem(key, value);
    return;
  }
  await SecureStore.setItemAsync(key, value);
}

async function deleteSessionValue(key: string): Promise<void> {
  if (Platform.OS === "web") {
    localStorage.removeItem(key);
    return;
  }
  await SecureStore.deleteItemAsync(key);
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  loginPage: {
    flex: 1,
    justifyContent: "center",
    paddingHorizontal: 24,
    gap: 13
  },
  logoBox: {
    width: 58,
    height: 58,
    borderRadius: 16,
    backgroundColor: colors.lime,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 8
  },
  logo: { color: colors.background, fontSize: 36, fontWeight: "900" },
  eyebrow: {
    color: colors.lime,
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 1.4
  },
  title: { color: colors.text, fontSize: 28, fontWeight: "800" },
  muted: { color: colors.muted, fontSize: 13, lineHeight: 20 },
  input: {
    minHeight: 50,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 9,
    backgroundColor: colors.surface,
    color: colors.text,
    paddingHorizontal: 14,
    fontSize: 14
  },
  loginHint: {
    color: colors.muted,
    textAlign: "center",
    fontSize: 11,
    marginTop: 6
  },
  header: {
    minHeight: 76,
    paddingHorizontal: 17,
    paddingVertical: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: 1,
    borderBottomColor: colors.border
  },
  headerTitle: { color: colors.text, fontSize: 18, fontWeight: "900" },
  headerSub: { color: colors.lime, fontSize: 10, letterSpacing: 1.6 },
  headerUser: { color: colors.muted, fontSize: 10, marginTop: 4 },
  headerTenant: { color: colors.muted, fontSize: 9, marginTop: 2 },
  networkBadge: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 20,
    flexDirection: "row",
    alignItems: "center",
    gap: 7
  },
  online: { backgroundColor: "#263d2b" },
  offline: { backgroundColor: "#4b302b" },
  networkDot: { width: 8, height: 8, borderRadius: 4 },
  onlineDot: { backgroundColor: colors.lime },
  offlineDot: { backgroundColor: colors.red },
  networkText: { color: colors.text, fontWeight: "800", fontSize: 9 },
  tabs: {
    flexDirection: "row",
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.border
  },
  tab: {
    flex: 1,
    minHeight: 52,
    alignItems: "center",
    justifyContent: "center",
    borderBottomWidth: 3,
    borderBottomColor: "transparent"
  },
  tabActive: { borderBottomColor: colors.lime },
  tabText: { color: colors.muted, fontSize: 11, fontWeight: "700" },
  tabTextActive: { color: colors.lime },
  content: { padding: 17, paddingBottom: 34, gap: 13 },
  sectionTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between"
  },
  sectionTitle: { color: colors.text, fontSize: 21, fontWeight: "800", marginTop: 4 },
  countBadge: {
    color: colors.background,
    backgroundColor: colors.lime,
    minWidth: 34,
    height: 30,
    borderRadius: 15,
    textAlign: "center",
    textAlignVertical: "center",
    fontWeight: "900",
    overflow: "hidden",
    paddingTop: 6
  },
  touchButton: {
    minHeight: 52,
    paddingHorizontal: 16,
    borderRadius: 9,
    backgroundColor: colors.lime,
    alignItems: "center",
    justifyContent: "center"
  },
  buttonDisabled: { opacity: 0.48 },
  touchButtonText: { color: colors.background, fontSize: 13, fontWeight: "900" },
  helper: { color: colors.muted, fontSize: 12, lineHeight: 18 },
  queueBadge: {
    alignSelf: "flex-start",
    color: colors.amber,
    backgroundColor: "#453b27",
    paddingVertical: 8,
    paddingHorizontal: 11,
    borderRadius: 6,
    fontSize: 10,
    fontWeight: "900",
    letterSpacing: 0.6
  },
  syncHint: { color: colors.amber, fontSize: 11 },
  assetCard: {
    minHeight: 76,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: 12,
    marginTop: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12
  },
  assetIcon: {
    width: 42,
    height: 42,
    borderRadius: 10,
    backgroundColor: colors.elevated,
    alignItems: "center",
    justifyContent: "center"
  },
  assetIconText: { color: colors.lime, fontSize: 25, fontWeight: "800" },
  assetText: { flex: 1 },
  assetCode: { color: colors.lime, fontSize: 10, fontWeight: "900" },
  assetName: { color: colors.text, fontSize: 13, fontWeight: "700", marginTop: 3 },
  assetMeta: { color: colors.muted, fontSize: 10, marginTop: 3 },
  chevron: { color: colors.muted, fontSize: 25 },
  label: { color: colors.text, fontSize: 12, fontWeight: "800", marginTop: 4 },
  assetChoices: { gap: 9, paddingVertical: 2 },
  assetChoice: {
    minWidth: 128,
    minHeight: 58,
    justifyContent: "center",
    paddingHorizontal: 11,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    backgroundColor: colors.surface
  },
  assetChoiceSelected: { borderColor: colors.lime, backgroundColor: "#303e2b" },
  choiceTitle: { color: colors.muted, fontSize: 11, fontWeight: "900" },
  choiceTitleSelected: { color: colors.lime },
  choiceSubtitle: { color: colors.text, fontSize: 10, marginTop: 4 },
  descriptionInput: { minHeight: 105, paddingTop: 12 },
  severityChoices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  severityChoice: {
    minHeight: 48,
    minWidth: 72,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 8,
    backgroundColor: colors.surface
  },
  severitySelected: { backgroundColor: colors.elevated },
  severityText: { fontSize: 10, fontWeight: "900" },
  photoButton: {
    minHeight: 62,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderWidth: 1,
    borderColor: colors.border,
    borderStyle: "dashed",
    borderRadius: 9,
    padding: 12
  },
  photoIcon: { color: colors.lime, fontSize: 26 },
  photoTitle: { color: colors.text, fontWeight: "800", fontSize: 12 },
  photoSubtitle: { color: colors.muted, fontSize: 10, marginTop: 4 },
  emptyState: {
    padding: 18,
    borderRadius: 9,
    backgroundColor: colors.surface,
    marginTop: 10
  },
  emptyText: { color: colors.muted, fontSize: 12, lineHeight: 18 },
  orderCard: {
    marginTop: 10,
    padding: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface
  },
  pendingCard: {
    marginTop: 2,
    padding: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface
  },
  pendingDate: { color: colors.muted, fontSize: 10, marginTop: 9 },
  orderTop: { flexDirection: "row", justifyContent: "space-between" },
  orderAsset: { color: colors.lime, fontWeight: "900", fontSize: 10 },
  orderPriority: { fontWeight: "900", fontSize: 10 },
  orderTitle: { color: colors.text, fontSize: 14, fontWeight: "800", marginTop: 10 },
  orderDescription: { color: colors.muted, fontSize: 11, marginTop: 5, lineHeight: 17 },
  orderStatus: { color: colors.blue, fontSize: 10, fontWeight: "900", marginTop: 10 },
  quickCopilot: { minHeight: 48, justifyContent: "center", marginTop: 7 },
  quickCopilotText: { color: colors.lime, fontWeight: "800", fontSize: 11 },
  copilotCard: {
    gap: 10,
    marginTop: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    backgroundColor: colors.surface
  },
  backButton: { alignSelf: "flex-start", paddingVertical: 5 },
  copilotHeading: { color: colors.text, fontSize: 17, fontWeight: "900" },
  copilotAnswer: {
    color: colors.text,
    fontSize: 12,
    lineHeight: 19,
    padding: 12,
    backgroundColor: colors.elevated,
    borderRadius: 8
  },
  logout: { minHeight: 48, alignItems: "center", justifyContent: "center" },
  logoutText: { color: colors.muted, fontSize: 11, fontWeight: "700" },
  scannerPage: { flex: 1, backgroundColor: "#000" },
  scannerOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "space-evenly",
    padding: 24,
    backgroundColor: "#0005"
  },
  scannerTitle: { color: "#fff", fontSize: 18, fontWeight: "900" },
  scanTarget: {
    width: 230,
    height: 230,
    borderWidth: 3,
    borderColor: colors.lime,
    borderRadius: 22
  }
});
