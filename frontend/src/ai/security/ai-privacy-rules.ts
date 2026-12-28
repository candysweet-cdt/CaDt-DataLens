// 规则与类别元信息（表驱动常量真源在 core/ai-settings/privacy-policy.ts）。
export {
    PRIVACY_KIND_META,
    DEFAULT_KIND_ENABLED,
    isPrivacyKindEnabled,
} from '../../core/ai-settings/privacy-policy.ts';
export {
    PRIVACY_KIND_SHORT_LABEL,
    looksLikeSecretValue,
    isValidIdCard,
    passesLuhn,
    isValidUscc,
    passesIbanMod97,
} from '../../core/ai-settings/privacy-redact.ts';
