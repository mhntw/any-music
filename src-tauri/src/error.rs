use serde::Serialize;

/// 命令统一错误：序列化成 `{ code, message }`。
/// 前端据 message 展示、据 code 判断类别，不必再从字符串里猜原因。
/// 目前只有播放链路相关的命令（取流、B站、音源请求）用了它，
/// 其余命令仍返回 String，由 `From<String>` 兼容。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: &'static str,
    pub message: String,
}

impl AppError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// 内部辅助函数仍以 String 报错，统一归到 internal，避免逐处改写
impl From<String> for AppError {
    fn from(message: String) -> Self {
        Self::new("internal", message)
    }
}

impl From<&str> for AppError {
    fn from(message: &str) -> Self {
        Self::new("internal", message)
    }
}

pub type AppResult<T> = Result<T, AppError>;
