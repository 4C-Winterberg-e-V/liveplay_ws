import type { ActionItem, AudioItem, CartOnlyItem, GroupItem } from '~/types/project';

/** What a cart can show: its own cue or action, a playlist item or group, or a tab. */
export type CartTarget = AudioItem | GroupItem | ActionItem;
import { isTabTarget, tabGroupView, tabIdOfTarget } from '~/utils/tabs';

export const useCartItems = () => {
  // Store cart-only items separately (not in the playlist). Held via
  // useState so the shared map is SSR-safe and — critically — its
  // initializer doesn't run at module-top-level, which combined with
  // the bidirectional auto-import between useCartItems and useProject
  // could trip Vite's ESM-cycle TDZ ("Cannot access '_$__useProject'
  // before initialization").
  const cartOnlyItems = useState<Map<string, CartOnlyItem>>(
    'useCartItems.cartOnlyItems',
    () => new Map(),
  );
  const { currentProject } = useProject();

  // Add an item that exists ONLY in the cart (not in playlist)
  const addCartOnlyItem = (item: CartOnlyItem) => {
    cartOnlyItems.value.set(item.uuid, item);
  };

  // Get cart item - checks both cart-only items and project items. A slot may
  // also hold a playlist GROUP, bound by reference rather than cloned (a copy
  // would duplicate every cue inside it) — discussion #61.
  const getCartItem = (slot: number): CartTarget | null => {
    if (!currentProject.value) return null;

    const cartItem = currentProject.value.cartItems.find(ci => ci.slot === slot);
    if (!cartItem) return null;
    return getCartTarget(cartItem.itemUuid);
  };

  // What a cart's binding points at: its own cue, a playlist item or group, or
  // a whole playlist tab (shown as a group, discussion #61), or an action cart.
  const getCartTarget = (uuid: string): CartTarget | null => {
    if (!currentProject.value) return null;
    if (isTabTarget(uuid)) {
      const { t } = useLocalization();
      return tabGroupView(currentProject.value, tabIdOfTarget(uuid), t('playlist.title'));
    }

    // First check cart-only items
    const cartOnlyItem = cartOnlyItems.value.get(uuid);
    if (cartOnlyItem) {
      return cartOnlyItem;
    }

    // Fallback to project items (for items dragged from playlist)
    const { findItemByUuid } = useProject();
    const item = findItemByUuid(uuid);
    if (!item) return null;
    return item.type === 'group' ? item as GroupItem : item as AudioItem;
  };

  // Update a cart-only item
  const updateCartOnlyItem = (uuid: string, item: CartOnlyItem) => {
    if (cartOnlyItems.value.has(uuid)) {
      cartOnlyItems.value.set(uuid, item);
    }
  };

  // Get a cart-only item by UUID
  const getCartOnlyItem = (uuid: string): CartOnlyItem | null => {
    return cartOnlyItems.value.get(uuid) || null;
  };

  // The same, for callers that want a cue: an action cart is not one.
  const getCartOnlyAudio = (uuid: string): AudioItem | null => {
    const item = cartOnlyItems.value.get(uuid);
    return item?.type === 'audio' ? item : null;
  };

  // Remove a cart-only item
  const removeCartOnlyItem = (uuid: string) => {
    cartOnlyItems.value.delete(uuid);
  };

  // Clear all cart-only items
  const clearCartOnlyItems = () => {
    cartOnlyItems.value.clear();
  };

  return {
    cartOnlyItems,
    addCartOnlyItem,
    getCartItem,
    getCartTarget,
    updateCartOnlyItem,
    getCartOnlyItem,
    getCartOnlyAudio,
    removeCartOnlyItem,
    clearCartOnlyItems
  };
};
