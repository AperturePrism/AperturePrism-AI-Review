// 读取 APK 的签名证书指纹，用于覆盖安装前的同签名检查。
//
// Android 只允许「包名相同 + 签名相同」的 APK 覆盖安装。历史版本由 CI 每次临时
// 生成 debug 密钥签名，所以旧版装上去之后，任何新包都会被系统安装器以
// INSTALL_FAILED_UPDATE_INCOMPATIBLE 拒绝，而拉起安装器的调用拿不到结果，
// 用户只看到「应用未安装」。这里提前把两边的证书指纹比一次，给出可执行的提示。
//
// 只解析 APK Signing Block 里的 v2 / v3 块（不校验签名本身，也不碰 v1 的
// META-INF）：本项目产出的包都是 v2 起签，解析不到就当「未知」，不拦截安装。

use std::path::Path;

use crate::bundle_store::sha256_hex;

const EOCD_SIGNATURE: u32 = 0x0605_4b50;
const SIG_BLOCK_MAGIC: &[u8] = b"APK Sig Block 42";
const SCHEME_V2: u32 = 0x7109_871a;
const SCHEME_V3: u32 = 0xf053_68c0;

/// 读文件的签名证书 SHA-256（小写十六进制）。读不到、没有 Signing Block、结构不认识都返回 None。
pub fn cert_sha256(path: &Path) -> Option<String> {
    let data = std::fs::read(path).ok()?;
    cert_sha256_from_bytes(&data)
}

/// 同 [`cert_sha256`]，但直接对内存里的 APK 内容工作，便于测试。
pub fn cert_sha256_from_bytes(data: &[u8]) -> Option<String> {
    let cd_offset = central_directory_offset(data)?;
    let cert = signing_certificate(data, cd_offset)?;
    Some(sha256_hex(cert))
}

/// EOCD 里的「中央目录起始偏移」。EOCD 之后最多还有 64KB 注释，所以从尾部往回找。
fn central_directory_offset(data: &[u8]) -> Option<usize> {
    if data.len() < 22 {
        return None;
    }
    let start = data.len().saturating_sub(22 + 0xffff);
    let mut index = data.len() - 22;
    loop {
        if data[index..index + 4] == EOCD_SIGNATURE.to_le_bytes() {
            let offset = u32::from_le_bytes(data[index + 16..index + 20].try_into().ok()?) as usize;
            // 被签名过的 APK 中间插了 Signing Block，但 EOCD 里的偏移按真实位置写，
            // 所以这里直接可用；越界说明文件损坏。
            return (offset < data.len()).then_some(offset);
        }
        if index == start {
            return None;
        }
        index -= 1;
    }
}

/// 从 Signing Block 里取第一张证书的 DER。v2 优先，没有再看 v3。
fn signing_certificate(data: &[u8], cd_offset: usize) -> Option<&[u8]> {
    if cd_offset < 32 {
        return None;
    }
    // 块尾：magic(16) + size(8)，紧贴在中央目录之前。
    if &data[cd_offset - 16..cd_offset] != SIG_BLOCK_MAGIC {
        return None;
    }
    let size = u64::from_le_bytes(data[cd_offset - 24..cd_offset - 16].try_into().ok()?) as usize;
    let block_start = cd_offset.checked_sub(size.checked_add(8)?)?;
    let pairs_end = cd_offset - 24;

    let mut v2_cert = None;
    let mut v3_cert = None;
    let mut position = block_start + 8;
    while position + 12 <= pairs_end {
        let length = u64::from_le_bytes(data[position..position + 8].try_into().ok()?) as usize;
        if length < 4 {
            return None;
        }
        let id = u32::from_le_bytes(data[position + 8..position + 12].try_into().ok()?);
        let value_end = position.checked_add(8)?.checked_add(length)?;
        if value_end > pairs_end {
            return None;
        }
        let value = &data[position + 12..value_end];
        match id {
            SCHEME_V2 => v2_cert = first_certificate(value),
            SCHEME_V3 if v3_cert.is_none() => v3_cert = first_certificate(value),
            _ => {}
        }
        position = value_end;
    }
    v2_cert.or(v3_cert)
}

/// v2 / v3 的 signer 里，signed-data 的第 2 个长度前缀序列是证书链，取第一张。
fn first_certificate(value: &[u8]) -> Option<&[u8]> {
    let (signers, _) = read_length_prefixed(value, 0)?;
    let (signer, _) = read_length_prefixed(signers, 0)?;
    let (signed_data, _) = read_length_prefixed(signer, 0)?;
    // 第 1 段是 digest 序列，跳过。
    let (_, after_digests) = read_length_prefixed(signed_data, 0)?;
    let (certs, _) = read_length_prefixed(signed_data, after_digests)?;
    let (cert, _) = read_length_prefixed(certs, 0)?;
    (!cert.is_empty()).then_some(cert)
}

/// 读一个 u32 长度前缀的片段，返回（内容，下一段的偏移）。
fn read_length_prefixed(data: &[u8], offset: usize) -> Option<(&[u8], usize)> {
    let end = offset.checked_add(4)?;
    if end > data.len() {
        return None;
    }
    let length = u32::from_le_bytes(data[offset..end].try_into().ok()?) as usize;
    let next = end.checked_add(length)?;
    if next > data.len() {
        return None;
    }
    Some((&data[end..next], next))
}

#[cfg(test)]
mod tests {
    use super::{cert_sha256_from_bytes, SCHEME_V2};
    use crate::bundle_store::sha256_hex;

    const MAGIC: &[u8] = b"APK Sig Block 42";

    fn length_prefixed(payload: &[u8]) -> Vec<u8> {
        let mut out = (payload.len() as u32).to_le_bytes().to_vec();
        out.extend_from_slice(payload);
        out
    }

    /// 拼一个只有 Signing Block + 空中央目录 + EOCD 的最小 APK。
    fn fake_apk(cert: &[u8], scheme: u32) -> Vec<u8> {
        let signed_data = [
            length_prefixed(b""),                            // digests
            length_prefixed(&length_prefixed(cert)),         // certificates
            length_prefixed(b""),                            // attributes
        ]
        .concat();
        let signer = [
            length_prefixed(&signed_data),
            length_prefixed(b""), // minSdk / maxSdk 等，解析时不看
            length_prefixed(b""), // signatures
            length_prefixed(b""), // public key
        ]
        .concat();
        let value = length_prefixed(&signer);

        let mut pair = (value.len() as u64 + 4).to_le_bytes().to_vec();
        pair.extend_from_slice(&scheme.to_le_bytes());
        pair.extend_from_slice(&value);

        let size = pair.len() as u64 + 8 + 16;
        let mut block = size.to_le_bytes().to_vec();
        block.extend_from_slice(&pair);
        block.extend_from_slice(&size.to_le_bytes());
        block.extend_from_slice(MAGIC);

        let cd_offset = block.len() as u32;
        let mut out = block;
        out.extend_from_slice(b"PK\x01\x02"); // 中央目录头，内容不参与解析

        // EOCD：签名 + 若干 0 字段，偏移 16 处放中央目录起点。
        let mut eocd = vec![0u8; 22];
        eocd[0..4].copy_from_slice(&0x0605_4b50u32.to_le_bytes());
        eocd[16..20].copy_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&eocd);
        out
    }

    #[test]
    fn reads_the_first_certificate_of_v2_block() {
        let apk = fake_apk(b"test-certificate", SCHEME_V2);
        assert_eq!(
            cert_sha256_from_bytes(&apk),
            Some(sha256_hex(b"test-certificate"))
        );
    }

    #[test]
    fn different_certificates_give_different_fingerprints() {
        let installed = fake_apk(b"old-key", SCHEME_V2);
        let update = fake_apk(b"new-key", SCHEME_V2);
        assert_ne!(
            cert_sha256_from_bytes(&installed),
            cert_sha256_from_bytes(&update)
        );
    }

    #[test]
    fn missing_signing_block_is_unknown_instead_of_wrong() {
        let mut apk = fake_apk(b"test-certificate", SCHEME_V2);
        // 把一个非签名块 id 换上去，解析不到证书应当返回 None，而不是报错或乱给值。
        let index = apk
            .windows(4)
            .position(|window| window == SCHEME_V2.to_le_bytes())
            .expect("scheme id 应当存在");
        apk[index..index + 4].copy_from_slice(&0x1234_5678u32.to_le_bytes());
        assert_eq!(cert_sha256_from_bytes(&apk), None);
    }

    #[test]
    fn truncated_file_is_unknown() {
        let apk = fake_apk(b"test-certificate", SCHEME_V2);
        assert_eq!(cert_sha256_from_bytes(&apk[..apk.len() - 8]), None);
        assert_eq!(cert_sha256_from_bytes(b""), None);
    }
}