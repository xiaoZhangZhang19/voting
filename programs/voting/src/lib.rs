/// Anchor 投票程序
///
/// 功能概述：
///   - 创建投票（Poll），包含描述、开始/结束时间
///   - 向投票添加候选人（Candidate）
///   - 在投票有效期内为候选人投票
///
/// 账户存储模型：
///   - Poll 账户：以 poll_id 的小端字节作为 PDA seed
///   - Candidate 账户：以 [poll_id 字节, 候选人名称字节] 作为 PDA seed
///     确保同一投票下候选人名称唯一，且与对应投票绑定
use anchor_lang::prelude::*;

declare_id!("2ntW41U1FYsysMTZutX94q9n5ySEz1KZx5krYCe1GrR8");

#[program]
pub mod voting {
    use super::*;

    /// 初始化一个新的投票（Poll）
    ///
    /// # 参数
    /// - `poll_id`：投票的唯一数字标识，用于推导 Poll 账户的 PDA 地址
    /// - `description`：投票描述，最长 280 个字符
    /// - `poll_start`：投票开始时间（Unix 时间戳，秒）
    /// - `poll_end`：投票结束时间（Unix 时间戳，秒），必须晚于 poll_start
    ///
    /// # 错误
    /// - `InvalidPollTime`：poll_start >= poll_end
    /// - `DescriptionTooLong`：description 超过 280 字符
    pub fn initialize_poll(
        ctx: Context<InitializePoll>,
        poll_id: u64,
        description: String,
        poll_start: u64,
        poll_end: u64,
    ) -> Result<()> {
        // 校验时间区间：开始时间必须严格早于结束时间
        require!(poll_start < poll_end, VotingError::InvalidPollTime);
        // 校验描述长度，防止链上账户空间溢出
        require!(description.len() <= 280, VotingError::DescriptionTooLong);

        // 获取 Poll 账户的可变引用并写入初始数据
        let poll = &mut ctx.accounts.poll;
        poll.poll_id = poll_id;
        poll.description = description;
        poll.poll_start = poll_start;
        poll.poll_end = poll_end;
        // 候选人数量初始为 0，每次 initialize_candidate 时递增
        poll.candidate_amount = 0;

        msg!("Poll initialized: id={}, description={}", poll.poll_id, poll.description);
        Ok(())
    }

    /// 向已有投票中添加一个候选人（Candidate）
    ///
    /// 候选人账户的 PDA seed 由 [poll_id 字节, candidate_name 字节] 组成，
    /// 因此同一投票下候选人名称天然唯一（重复名称会导致 PDA 冲突，交易失败）。
    ///
    /// # 参数
    /// - `candidate_name`：候选人名称，最长 64 字符
    /// - `_poll_id`：对应投票的 ID（用于推导 Poll 和 Candidate 的 PDA，前缀 `_` 表示指令内部不直接使用该值）
    ///
    /// # 错误
    /// - `CandidateNameTooLong`：candidate_name 超过 64 字符
    pub fn initialize_candidate(
        ctx: Context<InitializeCandidate>,
        candidate_name: String,
        _poll_id: u64,
    ) -> Result<()> {
        // 校验候选人名称长度，防止链上账户空间溢出
        require!(candidate_name.len() <= 64, VotingError::CandidateNameTooLong);

        let poll = &mut ctx.accounts.poll;
        let candidate = &mut ctx.accounts.candidate;

        // 投票的候选人计数器 +1，记录当前投票共有多少候选人
        poll.candidate_amount += 1;

        // 初始化候选人账户数据
        candidate.candidate_name = candidate_name.clone();
        candidate.candidate_votes = 0; // 初始票数为 0

        msg!("Candidate '{}' added to poll {}", candidate_name, poll.poll_id);
        Ok(())
    }

    /// 为指定候选人投一票
    ///
    /// 投票前会检查当前链上时间是否在投票有效期内。
    /// 每次调用使候选人票数加 1，Signer 账户作为投票人身份标识。
    ///
    /// # 参数
    /// - `_candidate_name`：候选人名称（用于推导 Candidate PDA，指令内部不直接使用）
    /// - `_poll_id`：投票 ID（用于推导 Poll 和 Candidate PDA，指令内部不直接使用）
    ///
    /// # 错误
    /// - `PollNotStarted`：当前时间早于 poll_start
    /// - `PollEnded`：当前时间晚于 poll_end
    pub fn vote(ctx: Context<Vote>, _candidate_name: String, _poll_id: u64) -> Result<()> {
        // Poll 账户只读，仅用于时间校验
        let poll = &ctx.accounts.poll;
        // Candidate 账户可变，用于递增票数
        let candidate = &mut ctx.accounts.candidate;

        // 从 Solana 运行时获取当前链上时钟
        let clock = Clock::get()?;
        // unix_timestamp 为 i64（有符号），转换为 u64 与存储的时间戳类型一致
        let current_time = clock.unix_timestamp as u64;

        // 确认投票已开始
        require!(
            current_time >= poll.poll_start,
            VotingError::PollNotStarted
        );
        // 确认投票尚未结束
        require!(
            current_time <= poll.poll_end,
            VotingError::PollEnded
        );

        // 候选人票数 +1
        candidate.candidate_votes += 1;

        msg!(
            "Voted for '{}'. Total votes: {}",
            candidate.candidate_name,
            candidate.candidate_votes
        );
        Ok(())
    }
}

// ─── 账户上下文 ────────────────────────────────────────────────────────────────

/// `initialize_poll` 指令所需的账户集合
#[derive(Accounts)]
// `#[instruction(...)]` 让 Anchor 能将指令参数用于账户约束（如 seeds）
#[instruction(poll_id: u64)]
pub struct InitializePoll<'info> {
    /// 交易发起人，支付 Poll 账户的租金（rent）
    #[account(mut)]
    pub signer: Signer<'info>,

    /// Poll 的链上存储账户（PDA）
    ///
    /// - `init`：指令执行时创建该账户
    /// - `payer = signer`：由 signer 支付账户创建所需的 SOL 租金
    /// - `space = Poll::INIT_SPACE`：按 Poll 结构体的 InitSpace 派生大小分配空间
    /// - `seeds`：使用 poll_id 的小端字节推导 PDA，确保每个 poll_id 对应唯一地址
    /// - `bump`：Anchor 自动找到并存储合法的 bump seed
    #[account(
        init,
        payer = signer,
        space = Poll::INIT_SPACE,
        seeds = [poll_id.to_le_bytes().as_ref()],
        bump,
    )]
    pub poll: Account<'info, Poll>,

    /// Solana 系统程序，创建新账户时必须包含
    pub system_program: Program<'info, System>,
}

/// `initialize_candidate` 指令所需的账户集合
#[derive(Accounts)]
#[instruction(candidate_name: String, poll_id: u64)]
pub struct InitializeCandidate<'info> {
    /// 交易发起人，支付 Candidate 账户的租金
    #[account(mut)]
    pub signer: Signer<'info>,

    /// 对应的 Poll 账户（已存在）
    ///
    /// - `mut`：需要修改 candidate_amount 字段
    /// - `seeds/bump`：通过 poll_id 验证该 Poll 账户的 PDA 合法性，防止传入伪造账户
    #[account(
        mut,
        seeds = [poll_id.to_le_bytes().as_ref()],
        bump,
    )]
    pub poll: Account<'info, Poll>,

    /// 候选人的链上存储账户（PDA）
    ///
    /// - `init`：创建新账户
    /// - `seeds`：[poll_id 字节, candidate_name 字节] 双重 seed
    ///   确保同一投票下同名候选人只能创建一次（重复则 PDA 冲突，交易失败）
    ///   同时将候选人与其所属投票绑定，不同投票下相同名称的候选人地址不同
    #[account(
        init,
        payer = signer,
        space = Candidate::INIT_SPACE,
        seeds = [poll_id.to_le_bytes().as_ref(), candidate_name.as_bytes()],
        bump,
    )]
    pub candidate: Account<'info, Candidate>,

    /// Solana 系统程序，创建新账户时必须包含
    pub system_program: Program<'info, System>,
}

/// `vote` 指令所需的账户集合
#[derive(Accounts)]
#[instruction(candidate_name: String, poll_id: u64)]
pub struct Vote<'info> {
    /// 投票人，需签名以证明身份；`mut` 是因为 Anchor 会扣除交易费
    #[account(mut)]
    pub signer: Signer<'info>,

    /// 对应的 Poll 账户（只读）
    ///
    /// 不需要 `mut`，仅读取 poll_start / poll_end 做时间校验
    /// seeds/bump 约束确保传入的是合法的 PDA 账户
    #[account(
        seeds = [poll_id.to_le_bytes().as_ref()],
        bump,
    )]
    pub poll: Account<'info, Poll>,

    /// 被投票的候选人账户（可变）
    ///
    /// - `mut`：需要递增 candidate_votes
    /// - seeds 约束同时验证候选人归属于指定 poll_id，防止跨投票混淆
    #[account(
        mut,
        seeds = [poll_id.to_le_bytes().as_ref(), candidate_name.as_bytes()],
        bump,
    )]
    pub candidate: Account<'info, Candidate>,
}

// ─── 账户数据结构 ──────────────────────────────────────────────────────────────

/// 投票（Poll）的链上数据结构
///
/// 存储一次投票的全部元信息。账户空间由 `#[derive(InitSpace)]` 自动计算，
/// `#[max_len(N)]` 宏告知 InitSpace 字符串字段的最大字节数。
#[account]
#[derive(InitSpace)]
pub struct Poll {
    /// 投票的唯一 ID，也是 PDA 推导的 seed 来源
    pub poll_id: u64,
    /// 投票描述，最长 280 字符（对标 Twitter 字符限制）
    #[max_len(280)]
    pub description: String,
    /// 投票开始时间（Unix 时间戳，秒）
    pub poll_start: u64,
    /// 投票结束时间（Unix 时间戳，秒）
    pub poll_end: u64,
    /// 当前已添加的候选人数量（每次 initialize_candidate 时 +1）
    pub candidate_amount: u64,
}

/// 候选人（Candidate）的链上数据结构
///
/// 每个候选人对应一个独立的 PDA 账户，
/// 账户地址由所属投票的 poll_id 和候选人名称共同决定。
#[account]
#[derive(InitSpace)]
pub struct Candidate {
    /// 候选人名称，最长 64 字符，也是 PDA seed 的组成部分
    #[max_len(64)]
    pub candidate_name: String,
    /// 该候选人累计获得的票数
    pub candidate_votes: u64,
}

// ─── 错误定义 ──────────────────────────────────────────────────────────────────

/// 投票程序自定义错误码
///
/// Anchor 会自动为每个变体分配从 6000 开始的错误码，
/// `#[msg(...)]` 定义错误返回给客户端时的可读描述。
#[error_code]
pub enum VotingError {
    /// poll_start >= poll_end 时触发
    #[msg("Poll start time must be before end time")]
    InvalidPollTime,
    /// description 超过 280 字符时触发
    #[msg("Description must be 280 characters or less")]
    DescriptionTooLong,
    /// candidate_name 超过 64 字符时触发
    #[msg("Candidate name must be 64 characters or less")]
    CandidateNameTooLong,
    /// 投票尚未到达 poll_start 时触发
    #[msg("Poll has not started yet")]
    PollNotStarted,
    /// 当前时间已超过 poll_end 时触发
    #[msg("Poll has already ended")]
    PollEnded,
}
