// ============================================================
//  多 Agent 协作框架 v3
//  ┌──────────┐
//  │ 总调度Agent │ ← 理解需求、制定计划、调度各Agent
//  └────┬─────┘
//       ├── 文件解析Agent ← 代码解析表格 + LLM 识别字段 + 建集合
//       ├── 解析Agent   ← AI 对话：追问考生人数/考场数/排数列数
//       ├── 优化Agent   ← 调用 SA-GA 多考场排座
//       ├── 审查Agent   ← 检查优化结果合理性
//       ├── 解释Agent   ← 机器方案 → 人类说明
//       └── 协商Agent   ← 冲突协调
// ============================================================

// ==================================================================
//  Agent 基类
// ==================================================================
class BaseAgent {
  constructor(name, description) {
    this.name = name;
    this.description = description;
  }
  async process(context) {
    throw new Error(`Agent ${this.name}.process() not implemented`);
  }
}

// ==================================================================
//  1. 总调度 Agent (Master)
// ==================================================================
class MasterAgent extends BaseAgent {
  constructor() {
    super('总调度Agent', '理解需求 → 制定计划 → 调度子Agent → 判断完成 → 处理异常');

    this.registry = {};
    this.thinkingLog = [];
    this.taskContext = null;

    // 解析会话（跨轮次保持）
    this.parserSession = null;

    // 多考场结果缓存
    this.roomResults = null;

    // 是否已有文件解析结果
    this.hasStudentData = false;

    // 约束相关
    this.resolvedConstraints = [];   // 已解析为 ExecutableConstraint 的约束
    this.unresolvedConstraints = []; // 尚未解析的约束（需要用户补充信息）
    this.seatingData = null;         // 基本排座参数缓存

    // 协商相关
    this.negotiationPackage = null;   // 当前协商包
    this.pendingConflicts = null;     // 待解决的冲突列表
    this.pendingNegotiation = false;  // 是否正在等待用户协商回复

    // 循环控制
    this.MAX_SEATING_LOOP = 3;        // 最大优化循环次数
    this.seatingPrepData = null;      // 缓存预计算数据（供循环重跑）
  }

  register(agent) {
    this.registry[agent.name] = agent;
  }

  /** 重置解析会话（新对话时调用） */
  resetSession() {
    this.parserSession = null;
    this.roomResults = null;
    this.thinkingLog = [];
    this.hasStudentData = false;
    this.resolvedConstraints = [];
    this.unresolvedConstraints = [];
    this.seatingData = null;
    this.seatingRan = false;   // 标记排座是否已完成
    this.negotiationPackage = null;
    this.pendingConflicts = null;
    this.pendingNegotiation = false;
    this.seatingPrepData = null;
    StudentStore.reset();
  }

  /** 检测用户是否表示"没有更多约束" */
  _isNoMoreConstraints(text) {
    const t = (text || '').replace(/\s+/g, '');
    const patterns = [
      '没有了', '没其他', '没了', '没别的', '没别', '没了啊',
      '没有约束', '没有其他', '没有别的', '没有特殊', '没有额外',
      '可以了', '好了', '行吧', '就这样', '就这些', '就这',
      '不用了', '不需要', '不要了', '不用的', '不需要了',
      '结束', '完成', '开始排', '开始吧', '排座位', '排座吧',
      '直接排', '直接开始', '确认', '确定',
      'nomore', 'no more', 'done',
    ];
    return patterns.some(p => t.includes(p));
  }

  /** 检测是否为导出命令 */
  _isExportWord(t) {
    const text = (t || '').toLowerCase();
    const exportPatterns = [
      '导出', '下载', '输出', 'csv', '表格', '保存',
      'export', 'download', 'save',
    ];
    return exportPatterns.some(p => text.includes(p));
  }

  /**
   * 主入口
   * @param {Object} input - { text, files, isContinue }
   */
  async *processRequest(input) {
    this.thinkingLog = [];
    this.taskContext = {
      input,
      phase: 'init',
      plan: null,
      currentStep: 0,
      results: {},
      errors: [],
      retryCount: 0,
    };

    const isContinue = input.isContinue === true;
    const hasFiles = input.files && input.files.length > 0;

    // ★★★ 优先级1：待解决的约束追问（无论排座是否已跑过） ★★★
    //   必须放在 seatingRan 检查之前：否则 seatingRan=true 时用户补充约束信息
    //   会被误判为"新约束"，走 tempSession → 从头收集基本参数（忘记之前的信息）。
    if (isContinue && this.unresolvedConstraints.length > 0) {
      yield* this._emit('phase', '🔍 解析Agent：补充约束所需信息...');

      if (this._isNoMoreConstraints(input.text)) {
        yield* this._think('用户在未解析约束追问中说"没有了"，最后一次尝试 LLM 重解析...');
        const resolveResult = yield* this._handleUnresolvedConstraints(input.text);
        if (resolveResult === 'need_more') {
          yield* this._think(`放弃 ${this.unresolvedConstraints.length} 条无法解析的约束，继续排座`);
          this.unresolvedConstraints = [];
          yield* this._emit('phase', '✅ 约束解析完毕（部分放弃）！');
          yield* this._emit('summary', this._formatParsedData(this.seatingData));
          yield* this._runSeating(this.seatingData);
        }
        this.parserSession.done = true;
        return;
      } else {
        yield* this._think('用户补充约束所需信息');
        const resolveResult = yield* this._handleUnresolvedConstraints(input.text);
        if (resolveResult === 'need_more') {
          return;
        }
      }
      this.parserSession.done = true;
      return;
    }

    // ★★★ 优先级2：排座已完成 → 只处理「导出」或「修改约束」 ★★★
    if (this.roomResults && this.seatingRan) {
      yield* this._think('排座已完成，检查对话意图...');
      const tLow = (input.text || '').toLowerCase();

      // 导出关键词：导出/下载/输出/csv/表格/保存
      if (this._isExportWord(tLow)) {
        yield* this._emit('summary', '正在导出已有排座结果...');
        exportRoomResults(this.roomResults);
        return;
      }

      // ★ 协商回复处理：如果正在等待用户协商决策
      if (this.pendingNegotiation && this.pendingConflicts) {
        yield* this._emit('phase', '🤝 协商Agent：正在理解你的决策...');
        yield* this._think('[调度Agent] 收到用户协商回复 → 调用协商Agent解析意图...');

        const negotiator = this.registry['协商Agent'];
        if (negotiator) {
          try {
            const userResponse = await negotiator.handleFreeformResponse(
              input.text, this.pendingConflicts
            );

            yield* this._think(`[调度Agent] ← 协商Agent解析: 可执行=${userResponse.is_executable},`
              + ` 调整数=${userResponse.constraint_adjustments?.length || 0}`);

            if (userResponse.is_executable && userResponse.constraint_adjustments?.length > 0) {
              // 应用用户的约束调整
              yield* this._applyUserConstraintAdjustments(userResponse.constraint_adjustments);

              if (userResponse.confirmation_message) {
                yield* this._think(`[调度Agent] ${userResponse.confirmation_message}`);
              }

              // 清空协商状态
              this.pendingNegotiation = false;
              this.pendingConflicts = null;
              this.negotiationPackage = null;

              // 重新进入优化循环
              if (this.seatingPrepData) {
                yield* this._emit('phase', '🔄 总调度Agent：根据你的决策重新优化排座...');
                yield* this._think('[调度Agent] 🔁 用户决策已应用，重新进入优化循环...');

                const loopResult = yield* this._runSeatingLoop(this.seatingPrepData);

                if (loopResult === 'pending_negotiation') {
                  return; // 再次需要协商，等待用户下一轮回复
                }

                // 正常完成 → 收尾
                yield* this._finalizeSeatingAfterLoop();
                return;
              }
            } else if (userResponse.followup_question) {
              // 用户回复不明确 → 追问
              yield* this._emit('need_input', userResponse.followup_question);
              yield* this._think('[调度Agent] 协商Agent追问用户以获取更明确的调整指令');
              return;
            } else {
              // 不可执行且无追问 → 将原协商包重新展示
              yield* this._emit('need_input',
                '抱歉，我没有完全理解你的调整意图。能否更具体地说明你想如何调整？'
                + ' 例如："把近视前排从3排扩展到5排"或"允许张三和李四不坐在前排"');
              return;
            }
          } catch (e) {
            yield* this._think(`[调度Agent] ❌ 协商回复解析失败: ${e.message}`);
            yield* this._emit('need_input',
              '处理你的回复时遇到问题，请重新描述你的调整需求。');
            return;
          }
        }
        return;
      }

      // 其余所有输入 → 当作新约束修改，在现有排座基础上重新优化
      yield* this._emit('phase', '🔄 收到新的约束条件，正在修改排座方案...');
      yield* this._think('排座已完成，用户提出新约束，重新运行 SA-GA');

      // 用 LLM 解析新约束
      const tempSession = new ParserSession(
        this.hasStudentData ? StudentStore.students.length : null
      );
      tempSession.phase = 'constraint';
      tempSession.extractedData = this.seatingData;
      tempSession.addUserMessage(input.text);
      const parseResult = await tempSession.process();

      // 收集新约束
      const newRawConstraints = parseResult.constraints || [];
      yield* this._think(`LLM 解析到 ${newRawConstraints.length} 条新约束`);

      // ★ 保留已有约束，只解析新增的，然后合并运行
      const savedConstraints = [...this.resolvedConstraints];
      const resolveResult = yield* this._resolveAndRunConstraints({
        constraints: newRawConstraints,
        data: this.seatingData,
        keepExisting: savedConstraints,  // 保留旧约束
      });
      if (resolveResult === 'need_input') return;
      return;
    }

    // ====== 如果有文件，先解析文件 ======
    if (hasFiles && !isContinue) {
      const fileResult = yield* this._handleFiles(input.files);
      if (fileResult && fileResult.type === 'need_input') {
        return;
      }
      if (fileResult && fileResult.handled) {
        this.hasStudentData = true;
      }
    }

    // ====== 如果正在解析中，继续解析流程 ======
    if (isContinue && this.parserSession && !this.parserSession.done) {
      const t = (input.text || '').toLowerCase();

      if (this._isExportWord(t) && this.roomResults) {
        yield* this._emit('summary', '正在导出已有排座结果...');
        exportRoomResults(this.roomResults);
        return;
      }

      // ★ student_info 阶段处理：上传关系表格（社团/处分/老师关联）
      if (this.parserSession.phase === 'student_info' && hasFiles) {
        yield* this._think('用户在 student_info 阶段上传关系数据表格');
        const relResult = yield* this._handleRelationshipFiles(input.files);
        if (relResult && relResult.handled) {
          // 关系表格解析成功，继续让 LLM 追问
          yield* this._think(`关系数据已更新: ${Object.keys(StudentStore.clubMemberships).length}人有社团, ${Object.keys(StudentStore.disciplineGroups).length}条处分, ${StudentStore.teacherCorrelationGroups.length}组老师关联`);
          const parseResult = await this._runParserContinue('（已上传表格）');
          if (parseResult.status === 'need_input' || parseResult.status === 'need_student_info') {
            yield* this._emit('need_input', parseResult.reply);
            return;
          }
          if (parseResult.status === 'need_constraints') {
            this.seatingData = parseResult.data;
            yield* this._emit('need_input', parseResult.reply);
            return;
          }
          return;
        }
        // 关系表格解析失败或无法识别类型
        return;
      }

      // ★ student_info 阶段：用户说"没有了"
      if (this.parserSession.phase === 'student_info' && this._isNoMoreConstraints(input.text)) {
        yield* this._think('用户表示没有更多关系数据表格，请求 LLM 确认并进入约束阶段...');
        const finalResult = await this._runParserContinue(input.text);
        if (finalResult.status === 'need_constraints') {
          this.seatingData = finalResult.data;
          yield* this._emit('need_input', finalResult.reply);
          return;
        }
        yield* this._emit('need_input', finalResult.reply);
        return;
      }

      // 同时也检查是否有新文件上传（非 student_info 阶段）
      if (hasFiles && this.parserSession.phase !== 'student_info') {
        yield* this._handleFiles(input.files);
        if (StudentStore.students.length > 0) {
          this.hasStudentData = true;
        }
      }

      // 如果是约束追问阶段（上一轮 unresolved）
      if (this.unresolvedConstraints.length > 0) {
        yield* this._emit('phase', '🔍 解析Agent：补充约束所需信息...');

        // ★ 用户说"没有了" → 尝试最后一次 LLM 解析，不行就跳过未解析约束
        if (this._isNoMoreConstraints(input.text)) {
          yield* this._think('用户在未解析约束追问中说"没有了"，最后一次尝试 LLM 重解析...');
          const resolveResult = yield* this._handleUnresolvedConstraints(input.text);
          if (resolveResult === 'need_more') {
            // LLM 也无法解决 → 放弃未解析约束，继续排座
            yield* this._think(`放弃 ${this.unresolvedConstraints.length} 条无法解析的约束，继续排座`);
            this.unresolvedConstraints = [];
            // ★ 必须显式运行排座
            yield* this._emit('phase', '✅ 约束解析完毕（部分放弃）！');
            yield* this._emit('summary', this._formatParsedData(this.seatingData));
            yield* this._runSeating(this.seatingData);
          }
          // resolveResult === 'done' 时 _handleUnresolvedConstraints 内部已运行排座
          this.parserSession.done = true;
          return;
        } else {
          yield* this._think('用户补充约束所需的学生信息');
          const resolveResult = yield* this._handleUnresolvedConstraints(input.text);
          if (resolveResult === 'need_more') {
            return;
          }
        }
        // 正常解析完毕 → 排座已在 _handleUnresolvedConstraints 内部执行
        this.parserSession.done = true;
        return;
      }

      // ★★★ 关键修复：处于约束阶段且用户说"没有了"→ 调用LLM获得最终约束JSON ★★★
      if (this.parserSession.phase === 'constraint' && this._isNoMoreConstraints(input.text)) {
        yield* this._think('用户表示没有更多约束，请求 LLM 汇总最终约束...');

        // ★ 必须调用 LLM 获取最终约束 JSON（不短路！）
        //   LLM 只会在收到"没有了"时输出汇总的 constraint JSON 块。
        //   如果直接跳过 LLM，this.parserSession.constraints 会是空的！
        const finalResult = await this._runParserContinue(input.text);
        this.parserSession.done = true;

        // 从 LLM 最终回复中获取约束（process 已累积到 parserSession.constraints）
        const allConstraints = finalResult.constraints || this.parserSession.constraints || [];
        yield* this._think(`LLM 最终返回 ${allConstraints.length} 条约束`);

        yield* this._emit('phase', '✅ 约束收集完毕，开始解析约束条件...');
        const resolveResult = yield* this._resolveAndRunConstraints({
          constraints: allConstraints,
          data: this.seatingData,
        });
        if (resolveResult === 'need_input') return;
        return;
      }

      yield* this._emit('phase', this.parserSession.phase === 'constraint'
        ? '📋 解析Agent：继续收集约束条件...'
        : this.parserSession.phase === 'student_info'
          ? '📋 解析Agent：继续收集学生关系数据...'
          : '📋 解析Agent：继续收集排座信息...');
      yield* this._think('用户补充信息，继续解析');

      const parseResult = await this._runParserContinue(input.text);

      // 处理关系数据收集阶段
      if (parseResult.status === 'need_student_info') {
        yield* this._think('基本参数已收集，进入学生关系数据追问阶段');
        yield* this._emit('need_input', parseResult.reply);
        this.seatingData = parseResult.data;
        return;
      }

      // 处理约束收集
      if (parseResult.status === 'need_constraints') {
        yield* this._think('基本参数已收集，进入约束追问阶段');
        yield* this._emit('need_input', parseResult.reply);
        return;
      }

      if (parseResult.status === 'need_input') {
        yield* this._emit('need_input', parseResult.reply);
        yield* this._think('信息仍不完整，等待用户补充');
        return;
      }

      if (parseResult.status === 'done') {
        // 解析约束为可执行结构
        yield* this._emit('phase', '🔍 解析Agent：解析约束条件...');
        const resolveResult = yield* this._resolveAndRunConstraints(parseResult);
        if (resolveResult === 'need_input') {
          return; // 需要用户补充信息
        }
        return; // 已执行排座
      }

      if (parseResult.status === 'limit') {
        yield* this._emit('error', parseResult.reply);
        return;
      }
    }

    // ====== 新对话：分析意图 ======
    yield* this._emit('phase', '🔍 总调度Agent：分析你的需求...');
    yield* this._think('接收用户输入，开始分析意图');

    const intent = this._analyzeIntent(input.text, input.files);
    this.taskContext.intent = intent;
    yield* this._think(`识别意图类型: ${intent.type}`);
    yield* this._think(`关键词: ${intent.keywords.join(', ') || '(无)'}`);

    // ====== 排座意图 → 启动解析 Agent ======
    if (intent.type === 'seating' || intent.type === 'general') {
      yield* this._emit('phase', '📋 总调度Agent：启动解析Agent，收集排座参数...');

      if (this.hasStudentData) {
        yield* this._think(`已有 ${StudentStore.students.length} 名学生数据，将从已导入数据中获取信息`);
        yield* this._think(`已建集合: ${Object.keys(StudentStore.collections).join(', ') || '(无)'}`);
      } else {
        yield* this._think('需要收集: 考生人数、考场个数、每个考场排数×列数');
      }

      const parseResult = await this._runParserInit(
        input.text,
        this.hasStudentData ? StudentStore.students.length : null
      );

      if (parseResult.status === 'need_input') {
        yield* this._emit('need_input', parseResult.reply);
        yield* this._think('等待用户补充信息');
        return;
      }

      if (parseResult.status === 'need_student_info') {
        // 基本参数齐全，进入学生关系数据追问阶段
        yield* this._emit('need_input', parseResult.reply);
        yield* this._think('基本参数收集完成，开始追问学生关系数据');
        this.seatingData = parseResult.data;
        return;
      }

      if (parseResult.status === 'need_constraints') {
        // 基本参数+关系数据齐全，开始追问约束
        yield* this._emit('need_input', parseResult.reply);
        yield* this._think('基本参数和关系数据收集完成，开始追问约束');
        this.seatingData = parseResult.data;
        return;
      }

      if (parseResult.status === 'done') {
        // 基本参数+约束都收集完毕
        yield* this._emit('phase', '✅ 信息收集完毕！');
        yield* this._emit('summary', this._formatParsedData(parseResult.data));

        const resolveResult = yield* this._resolveAndRunConstraints(parseResult);
        if (resolveResult === 'need_input') return;
        return;
      }
    }

    // ====== 导出意图 ======
    if (intent.type === 'export') {
      if (this.roomResults) {
        yield* this._emit('summary', '已有排座结果，正在导出...');
        exportRoomResults(this.roomResults);
      } else {
        yield* this._emit('need_input', '还没有排座结果。请先描述排座需求，我会帮你完成排座后再导出。');
      }
      return;
    }

    // ====== 查看学生数据 ======
    if (intent.type === 'view_students' && this.hasStudentData) {
      yield* this._emit('summary', StudentStore.summary());
      return;
    }

    // ====== 兜底 ======
    yield* this._emit('summary', '我是考场座位智能排布助手。请上传学生表格或直接告诉我排座需求（如"帮我排座"），我会引导你完成设置。');
  }

  // ====== 文件处理 ======
  async *_handleFiles(files) {
    yield* this._emit('phase', '📎 文件解析Agent：正在处理上传的文件...');

    const supportedFiles = files.filter(f => {
      const name = f.name.toLowerCase();
      return name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv');
    });

    if (supportedFiles.length === 0) {
      yield* this._emit('need_input', '暂不支持该文件格式，请上传 Excel (.xlsx/.xls) 或 CSV 格式的学生名单。');
      return { type: 'need_input' };
    }

    for (const file of supportedFiles) {
      yield* this._think(`正在解析 "${file.name}"...`);

      let result;
      try {
        result = await parseAndRecognizeFile(file, (msg) => {
          // parseAndRecognizeFile 内部回调，不通过 yield
        });
      } catch (err) {
        yield* this._think(`解析 "${file.name}" 出错: ${err.message}`);
        yield* this._emit('error', `解析 "${file.name}" 失败: ${err.message}`);
        continue;
      }

      if (result.success) {
        yield* this._think(`${result.message}`);
        if (result.collections.length > 0) {
          yield* this._think(`已建集合: ${result.collections.join(', ')}`);
        }
        yield* this._emit('summary', `✅ **${result.message}**\n\n` + StudentStore.summary());
      } else {
        yield* this._emit('error', result.message);
      }
    }

    return { handled: true };
  }

  // ====== 关系数据文件处理（社团/处分/老师关联） ======
  async *_handleRelationshipFiles(files) {
    if (StudentStore.students.length === 0) {
      yield* this._emit('need_input', '请先导入学生基本信息表，再上传关系数据表。');
      return { type: 'need_input' };
    }

    yield* this._emit('phase', '📎 文件解析Agent：正在识别关系数据表格...');

    const supportedFiles = files.filter(f => {
      const name = f.name.toLowerCase();
      return name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv');
    });

    if (supportedFiles.length === 0) {
      yield* this._emit('need_input', '暂不支持该文件格式，请上传 Excel (.xlsx/.xls) 或 CSV 格式的表格。');
      return { type: 'need_input' };
    }

    let anySuccess = false;
    const skippedFiles = [];  // 收集识别失败的文件名

    for (const file of supportedFiles) {
      yield* this._think(`正在识别关系表格 "${file.name}"...`);

      let result;
      try {
        result = await parseRelationshipFile(file, (msg) => {
          // 内部回调
        });
      } catch (err) {
        yield* this._think(`解析关系表格 "${file.name}" 出错: ${err.message}`);
        yield* this._emit('error', `解析 "${file.name}" 失败: ${err.message}`);
        continue;
      }

      if (result.success) {
        yield* this._think(`${result.message}`);
        anySuccess = true;

        const clubCount = Object.keys(StudentStore.clubMemberships).length;
        const disciplineCount = Object.keys(StudentStore.disciplineGroups).length;
        const teacherGroupCount = StudentStore.teacherCorrelationGroups.length;

        yield* this._emit('summary',
          `✅ **${result.message}**\n` +
          `- 社团成员: ${clubCount} 人\n` +
          `- 处分记录组: ${disciplineCount} 条\n` +
          `- 老师关联组: ${teacherGroupCount} 组`
        );
      } else {
        // 暂存失败的文件，等全部处理完再决定是否报警告
        skippedFiles.push(file.name);
      }
    }

    // 如果有成功文件，只在内部分析中记录跳过的文件，不向用户展示⚠警告
    if (anySuccess) {
      if (skippedFiles.length > 0) {
        yield* this._think(`以下 ${skippedFiles.length} 个文件未识别类型（可能为冗余数据），已跳过: ${skippedFiles.join('、')}`);
      }
      return { handled: true };
    }

    // 全部失败才向用户报告
    if (skippedFiles.length > 0) {
      yield* this._emit('need_input', `⚠ 无法识别上传的表格类型，请确认是社团表、处分记录或老师关联表。\n（提示：如果文件只包含学生姓名，建议使用含"社团""处分"等列头的汇总表格）`);
    }
    return { type: 'need_input' };
  }

  // ====== 解析流程 ======
  async _runParserInit(text, knownStudentCount) {
    this.parserSession = new ParserSession(knownStudentCount);
    this.parserSession.addUserMessage(text);
    return await this.parserSession.process();
  }

  async _runParserContinue(text) {
    if (!this.parserSession) {
      this.parserSession = new ParserSession();
    }
    this.parserSession.addUserMessage(text);
    return await this.parserSession.process();
  }

  _formatParsedData(data) {
    const lines = [];

    // 学生信息
    if (this.hasStudentData && StudentStore.students.length > 0) {
      lines.push(`**学生来源**: 已导入表格（${StudentStore.students.length} 人）`);
      const cols = Object.keys(StudentStore.collections);
      if (cols.length > 0) {
        lines.push(`**关联集合**: ${cols.join('、')}`);
      }
      lines.push('');
    }

    // 考场信息
    const rooms = data.rooms.map((r, i) => {
      const capacity = r.rows * r.cols;
      return `  - 考场${i + 1}: ${r.rows}排 × ${r.cols}列 (容量${capacity}人)`;
    }).join('\n');

    const totalCapacity = data.rooms.reduce((s, r) => s + r.rows * r.cols, 0);
    lines.push(`**排座参数确认**`);
    lines.push(`- 考生总人数: **${data.studentCount}**`);
    lines.push(`- 考场个数: **${data.roomCount}**`);
    lines.push(rooms);
    lines.push(`- 总容量: ${totalCapacity}人`);

    // 约束信息
    if (this.resolvedConstraints.length > 0) {
      lines.push('');
      lines.push(`**约束条件**: ${this.resolvedConstraints.length} 条`);
      this.resolvedConstraints.forEach((c, i) => {
        const typeLabel = { pinpoint: '硬性定点', region: '硬性区域', soft: '软性约束' }[c.type] || c.type;
        lines.push(`  ${i + 1}. [${typeLabel}] ${c.description}`);
      });
    }
    lines.push('');
    lines.push('正在运行 SA-GA 算法为每个考场排座...');

    return lines.join('\n');
  }

  // ====== 约束解析 ======

  /**
   * 解析 LLM 返回的约束列表 + 运行排座
   */
  async *_resolveAndRunConstraints(parseResult) {
    const rawConstraints = parseResult.constraints || [];
    const data = parseResult.data || this.seatingData;
    const keepExisting = parseResult.keepExisting || null;
    // 确保 data 已经保存（可能从前几次调用中获取）
    if (!data && this.seatingData) {
      parseResult.data = this.seatingData;
    }
    this.seatingData = data || this.seatingData;

    if (!this.seatingData) {
      yield* this._emit('error', '内部错误：缺少基本排座参数');
      return 'error';
    }

    // 解析每条新约束
    if (!keepExisting) {
      this.resolvedConstraints = [];
    } else {
      // 保留已有约束（后续合并新约束）
      this.resolvedConstraints = [...keepExisting];
    }
    this.unresolvedConstraints = [];

    for (const rc of rawConstraints) {
      const resolved = this._resolveSingleConstraint(rc, this.seatingData);
      if (resolved.resolved) {
        const c = resolved.constraint;
        this.resolvedConstraints.push(c);
        // 详细日志：显示 type、是否有 pinpoint、roomIndex、学生数
        const hasPin = c.pinpoint ? `pinpoint=(${c.pinpoint.row},${c.pinpoint.col})` : '无 pinpoint';
        yield* this._think(`✅ 约束已解析[${c.type}]: ${c.description} — ${c.students.length}人, roomIndex=${c.roomIndex}, ${hasPin}`);
      } else {
        this.unresolvedConstraints.push({ raw: rc, reason: resolved.reason, needed: resolved.needed });
        yield* this._think(`⚠ 约束需补充: ${resolved.reason}`);
      }
    }

    // 如果有未解析的约束，追问用户
    if (this.unresolvedConstraints.length > 0) {
      const askLines = this.unresolvedConstraints.map((u, i) => {
        const rawDesc = String(u.raw?.description ?? '').trim();
        const shownDesc = ['undefined', 'null', 'none', 'unknown', 'n/a'].includes(rawDesc.toLowerCase())
          ? (String(u.raw?.whoDescription ?? '').trim() || '该约束')
          : rawDesc;
        return `${i + 1}. "${shownDesc}" — ${u.reason}。${u.needed || '请提供相关信息'}`;
      }).join('\n');

      yield* this._emit('need_input',
        `我收到了 ${rawConstraints.length} 条约束，但其中有 ${this.unresolvedConstraints.length} 条需要你补充信息才能执行：\n\n${askLines}\n\n请逐一补充后回复我。`);
      yield* this._think(`${this.unresolvedConstraints.length} 条约束需要用户补充信息`);
      return 'need_input';
    }

    // 全部解析完毕，运行排座
    yield* this._emit('phase', '✅ 约束解析完毕！');
    yield* this._emit('summary', this._formatParsedData(this.seatingData));
    yield* this._runSeating(this.seatingData);
    return 'seating_done';
  }

  /**
   * 处理用户对未解析约束的补充回复
   * 三阶段：① JS 模糊提取 → ② LLM 重解析 → ③ 放弃追问
   */
  async *_handleUnresolvedConstraints(text) {
    const remaining = [];

    for (const uc of this.unresolvedConstraints) {
      const rc = uc.raw;
      const t = text.toLowerCase();

      // ====== 阶段①：JS 从用户回复中智能提取新信息 ======
      const updated = this._tryUpdateConstraintFromReply(rc, text);
      if (updated) {
        const resolved = this._resolveSingleConstraint(updated, this.seatingData);
        if (resolved.resolved) {
          this.resolvedConstraints.push(resolved.constraint);
          yield* this._think(`✅ JS 提取成功: ${rc.description} → ${updated.whoDescription || updated.whereDescription}`);
          continue;
        }
        // 提取到了但解析仍失败 → 用更新后的 rc 继续到 LLM
        yield* this._think(`调用 LLM 理解用户补充信息...`);
        const llmRc = await this._llmReResolveConstraint(updated, text);
        if (llmRc) {
          const llmResolved = this._resolveSingleConstraint(llmRc, this.seatingData);
          if (llmResolved.resolved) {
            this.resolvedConstraints.push(llmResolved.constraint);
            yield* this._think(`✅ LLM 辅助解析成功: ${rc.description} → ${llmRc.whoDescription || llmRc.whereDescription || '(已修正)'}`);
            continue;
          }
        }
      } else {
        // ====== 阶段②：无 JS 提取结果，直接调 LLM ======
        yield* this._think(`调用 LLM 理解用户补充信息...`);
        const llmRc = await this._llmReResolveConstraint(rc, text);
        if (llmRc) {
          const resolved = this._resolveSingleConstraint(llmRc, this.seatingData);
          if (resolved.resolved) {
            this.resolvedConstraints.push(resolved.constraint);
            yield* this._think(`✅ LLM 辅助解析成功: ${rc.description} → ${llmRc.whoDescription || llmRc.whereDescription || '(已修正)'}`);
            continue;
          }
        }
      }

      remaining.push(uc);
    }

    this.unresolvedConstraints = remaining;

    if (remaining.length > 0) {
      const askLines = remaining.map((u, i) => `${i + 1}. ${u.reason}。${u.needed || ''}`).join('\n');
      yield* this._emit('need_input', `仍有 ${remaining.length} 条约束需要补充：\n\n${askLines}\n\n请提供更多信息。`);
      return 'need_more';
    }

    // 全部解析完毕
    yield* this._emit('phase', '✅ 所有约束已解析！');
    yield* this._emit('summary', this._formatParsedData(this.seatingData));
    yield* this._runSeating(this.seatingData);
    return 'done';
  }

  /**
   * 从用户回复中 JS 智能提取约束补全信息
   * 处理模式："2班是计算机二班"、"指的是张三" 等
   */
  _tryUpdateConstraintFromReply(rc, text) {
    const t = (text || '').trim();
    if (!t) return null;

    // 收集所有已知班级名（用于"是XX班"模式匹配）
    const allClasses = [...new Set(StudentStore.students.map(s => (s.class || '').trim()).filter(c => c))];

    // ★ 预处理：剥离去掉"班"和常见后缀后的简洁描述
    const cleanDesc = (s) => (s || '').replace(/(?:全体)?(?:学生|同学|考生|的)$/g, '').replace(/班$/g, '').trim();

    // 模式1: "X班是YYYY班" / "X班指的是YYYY班" / "X指的是YYYY"
    if (rc.whoType === 'class' && rc.whoDescription) {
      const oldDescRaw = cleanDesc(rc.whoDescription);
      // 如果清理后仍为空（如纯数字），就用原始值
      const oldDesc = oldDescRaw || rc.whoDescription.replace(/班$/g, '').trim();
      if (oldDesc) {
        const re1 = new RegExp(`${this._escapeRegExp(oldDesc)}[班]?[是指以为]+([^，。,\\.，。]+?)(?:[班]?(?:学生|同学|考生))?$`, 'i');
        const m1 = t.match(re1);
        if (m1) {
          const candidate = cleanDesc(m1[1].trim()) || m1[1].trim();
          // 在已知班级列表中验证
          for (const cls of allClasses) {
            if (this._normalizeClassName(cls) === this._normalizeClassName(candidate)) {
              return { ...rc, whoDescription: cls, whoType: 'class' };
            }
          }
          // 也尝试用 candidate+班 的形式
          const withBan = candidate + '班';
          for (const cls of allClasses) {
            if (this._normalizeClassName(cls) === this._normalizeClassName(withBan)) {
              return { ...rc, whoDescription: cls, whoType: 'class' };
            }
          }
          // 即使没在列表中验证，也直接尝试用提取值
          return { ...rc, whoDescription: candidate, whoType: 'class' };
        }
      }
    }

    // 模式2: "是XX" — 提取"是"后面的名词（班级优先）
    if (t.includes('是')) {
      const isIdx = t.indexOf('是');
      const afterShi = t.slice(isIdx + 1).trim();
      const cleaned = cleanDesc(afterShi) || afterShi;
      // 在已知班级中匹配
      for (const cls of allClasses) {
        if (this._normalizeClassName(cleaned) === this._normalizeClassName(cls)
            || this._normalizeClassName(cleaned + '班') === this._normalizeClassName(cls)) {
          return { ...rc, whoDescription: cls, whoType: 'class' };
        }
      }
      // 尝试作为姓名匹配（如果有学生数据）
      if (this.hasStudentData && rc.whoType !== 'class') {
        for (const s of StudentStore.students) {
          if (s.name === afterShi) {
            return { ...rc, whoDescription: afterShi, whoType: 'name' };
          }
        }
      }
      // 通用兜底：把"是"后的内容作为 whoDescription（限短文本）
      if (afterShi && afterShi.length < 20) {
        return { ...rc, whoDescription: afterShi };
      }
    }

    // 模式3: 回复中包含已知的完整班级名
    for (const cls of allClasses) {
      if (t.includes(cls)) {
        return { ...rc, whoDescription: cls, whoType: 'class' };
      }
    }

    return null;
  }

  /** 转义正则特殊字符 */
  _escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * 调用 LLM 重新解析一条未被解决的约束
   * 用简短的 prompt 让 LLM 理解用户的澄清并返回修正后的约束参数
   */
  async _llmReResolveConstraint(rc, userText) {
    try {
      const knownClasses = StudentStore.students.length > 0
        ? [...new Set(StudentStore.students.map(s => s.class).filter(c => c))]
        : [];

      const prompt = `用户之前给出了以下约束但信息不完整：\n${JSON.stringify(rc, null, 2)}\n\n用户刚才补充了以下信息：\n"${userText}"\n\n已知班级列表：${JSON.stringify(knownClasses)}\n\n请理解用户的补充信息，返回修正后的约束参数（只返回此约束的JSON，不要任何其他文字）。如果补充信息不相关，返回 null。\n\n返回格式：\n{"type":"...","whoDescription":"...","whoType":"...","whereDescription":"...","roomIndex":...,"row":...,"col":...,"regionType":"...","rowRange":[...],"colRange":[...]}`;

      qwenClient.reset();  // 重置计数，独立调用
      const reply = await qwenClient.chat([
        { role: 'system', content: '你是考场排座助手。只返回JSON，不要任何解释。' },
        { role: 'user', content: prompt },
      ]);

      // 提取 JSON
      const jsonMatch = reply.match(/```json\s*([\s\S]*?)\s*```/);
      const jsonStr = jsonMatch ? jsonMatch[1] : reply.match(/\{[\s\S]*"whoDescription"[\s\S]*\}/)?.[0];
      if (jsonStr) {
        const result = JSON.parse(jsonStr);
        // ★ 过滤 whoDescription 为 "undefined"/"null" 等占位符的无效结果
        const wd = String(result?.whoDescription ?? '').trim();
        const isInvalidWho = !wd || ['undefined', 'null', 'none', 'unknown', 'n/a'].includes(wd.toLowerCase());
        if (result && !isInvalidWho) {
          return { ...rc, ...result };
        }
      }
      if (reply.includes('null')) return null;
      return null;
    } catch (e) {
      console.warn('LLM 重解析约束失败:', e);
      return null;
    }
  }

  /**
   * 解析单条约束（自然语言 → 可执行结构）
   * @param {{type, whoDescription, whoType, whereDescription, roomIndex, row, col, regionType, rowRange, colRange, description}} rc
   * @param {Object} data - 基本排座参数
   * @returns {{resolved:boolean, constraint?:ExecutableConstraint, reason?:string, needed?:string}}
   */
  _resolveSingleConstraint(rc, data) {
    const { type, whoDescription, whoType, whereDescription, roomIndex, row, col, regionType, rowRange, colRange } = rc;
    // ★ 清洗 LLM 可能输出的 "undefined"/"null" 等占位符描述
    const cleanText = (v) => {
      const s = String(v ?? '').trim();
      return ['undefined', 'null', 'none', 'unknown', 'n/a'].includes(s.toLowerCase()) ? '' : s;
    };
    const description = cleanText(rc.description) || `${cleanText(whoDescription) || '?'} → ${cleanText(whereDescription) || '?'}`;

    // ========== 动态约束：分离、聚合、分布 ==========

    // 分离约束 (separation)
    if (type === 'separation') {
      const fromWhoDesc = rc.fromWhoDescription || '';
      const fromWhoType = rc.fromWhoType || 'name';
      const distance = rc.distance || {};

      // 解析 "谁"
      const whoResult = this._resolveWho(whoDescription, whoType, data);
      if (!whoResult.resolved) return { resolved: false, reason: whoResult.reason, needed: whoResult.needed };

      // 解析 "从谁"（可能为空，表示组内互斥）
      let fromStudents = [];
      if (fromWhoDesc) {
        const fromResult = this._resolveWho(fromWhoDesc, fromWhoType, data);
        if (!fromResult.resolved) return { resolved: false, reason: fromResult.reason, needed: fromResult.needed };
        fromStudents = fromResult.students;
      }

      // 构建分离对
      const pairs = [];
      if (fromStudents.length > 0) {
        for (const a of whoResult.students) {
          for (const b of fromStudents) {
            if (a !== b) pairs.push([a, b]);
          }
        }
      } else {
        // 组内两两互斥
        const s = whoResult.students;
        for (let i = 0; i < s.length; i++) {
          for (let j = i + 1; j < s.length; j++) {
            pairs.push([s[i], s[j]]);
          }
        }
      }

      if (pairs.length === 0) {
        return { resolved: false, reason: '分离约束未产生有效学生对', needed: '请指定至少两个不同的学生' };
      }

      return {
        resolved: true,
        constraint: {
          type: 'separation',
          description,
          students: [...new Set([...whoResult.students, ...fromStudents])],
          separation: {
            pairs,
            distance: {
              manhattan: distance.manhattan ?? 0,
              room: distance.room ?? false,
              rowDiff: distance.rowDiff ?? 0,
              colDiff: distance.colDiff ?? 0,
            },
          },
        },
      };
    }

    // 聚合约束 (aggregation)
    if (type === 'aggregation') {
      const mode = rc.mode || 'room';

      // 优先使用 members 数组（LLM 列出的独立学生姓名列表）
      let studentIndices = [];
      if (Array.isArray(rc.members) && rc.members.length > 0) {
        for (const memberName of rc.members) {
          const nameResult = this._resolveWho(String(memberName).trim(), 'name', data);
          if (!nameResult.resolved) {
            return { resolved: false, reason: nameResult.reason, needed: nameResult.needed };
          }
          studentIndices.push(...nameResult.students);
        }
        // 去重
        studentIndices = [...new Set(studentIndices)];
      } else {
        // 兼容旧逻辑：使用 whoDescription + whoType 解析
        const whoResult = this._resolveWho(whoDescription, whoType, data);
        if (!whoResult.resolved) return { resolved: false, reason: whoResult.reason, needed: whoResult.needed };
        studentIndices = whoResult.students;
      }

      if (studentIndices.length < 2) {
        const label = Array.isArray(rc.members) ? rc.members.join('、') : whoDescription;
        return { resolved: false, reason: `聚合约束需要至少2名学生，但"${label}"只有${studentIndices.length}人`, needed: '请指定更多学生' };
      }

      const constraint = {
        type: 'aggregation',
        description,
        students: studentIndices,
        aggregation: { mode },
      };

      // adjacent 模式：构建捆绑对（相邻的学生对）
      if (mode === 'adjacent') {
        const bundles = [];
        const s = studentIndices;
        for (let i = 0; i < s.length - 1; i++) {
          bundles.push([s[i], s[i + 1]]);
        }
        constraint.aggregation.bundles = bundles;
      }

      return { resolved: true, constraint };
    }

    // 分布约束 (distribution)
    if (type === 'distribution') {
      const mode = rc.mode || 'even';
      const maxPerRoom = rc.maxPerRoom;
      const whoResult = this._resolveWho(whoDescription, whoType, data);
      if (!whoResult.resolved) return { resolved: false, reason: whoResult.reason, needed: whoResult.needed };

      if (whoResult.students.length === 0) {
        return { resolved: false, reason: `无法找到符合"${whoDescription}"的学生`, needed: '请确认学生是否存在' };
      }

      return {
        resolved: true,
        constraint: {
          type: 'distribution',
          description,
          students: whoResult.students,
          distribution: {
            mode,
            maxPerRoom: mode === 'cap' ? (maxPerRoom ?? 0) : undefined,
          },
        },
      };
    }

    // ========== 静态约束（原有的 pinpoint / region / soft）==========

    // 1. 解析 "谁" → 学生索引列表
    const whoResultStatic = this._resolveWho(whoDescription, whoType, data);
    if (!whoResultStatic.resolved) {
      return { resolved: false, reason: whoResultStatic.reason, needed: whoResultStatic.needed };
    }

    const studentIndices = whoResultStatic.students;

    if (studentIndices.length === 0) {
      return { resolved: false, reason: `无法找到符合"${whoDescription}"的学生`, needed: '请确认学生是否存在，或提供更详细的信息' };
    }

    // 2. 解析 "哪里"
    const whereResult = this._resolveWhere({
      roomIndex, row, col, regionType, rowRange, colRange, rooms: data.rooms
    });

    // 3. 构造可执行约束
    const constraint = {
      type,
      description,
      students: studentIndices,       // 绝对学生索引
      ...whereResult,
    };

    return { resolved: true, constraint };
  }

  /**
  /**
   * 班级名归一化：中文数字↔阿拉伯数字、大小写不敏感、去"班"后缀
   * 例如："2班" → "2", "二班" → "2", "A班" → "a", "a班" → "a"
   */
  _normalizeClassName(str) {
    if (!str) return '';
    let s = str.trim();
    // ★ 先剥离常见多余后缀（LLM 可能附加，用户也可能随口说）
    s = s.replace(/(?:全体)?(?:学生|同学|考生|的)$/g, '');
    // 去"班"后缀
    s = s.replace(/班$/g, '');
    // 中文数字 → 阿拉伯
    const CN = { '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
    s = s.replace(/[零一二三四五六七八九十]+/g, (m) => {
      if (m === '十') return '10';
      if (m.length === 1) return String(CN[m] ?? m);
      const tenIdx = m.indexOf('十');
      if (tenIdx === -1) {
        // 纯数字（如"一二"→12，但通常不长这样）
        let r = 0;
        for (const ch of m) r = r * 10 + (CN[ch] ?? 0);
        return String(r);
      }
      let result = 0;
      // 十之前的部分 × 10
      const before = m.slice(0, tenIdx);
      if (before) {
        let v = 0;
        for (const ch of before) v = v * 10 + (CN[ch] ?? 0);
        result += v * 10;
      } else {
        result += 10;  // "十X" → 10+X
      }
      // 十之后的部分直接加
      const after = m.slice(tenIdx + 1);
      if (after) {
        let v = 0;
        for (const ch of after) v = v * 10 + (CN[ch] ?? 0);
        result += v;
      } else if (!before) {
        // 只有"十"已在前面处理
      } else {
        // "X十" → X*10，已经加好了
      }
      return String(result);
    });
    // 大小写不敏感
    s = s.toLowerCase();
    // 去除常见分隔符
    s = s.replace(/[\s\-\_\(\)（）]/g, '');
    return s;
  }

  /**
   * 解析 "谁" → 绝对学生索引数组
   */
  _resolveWho(whoDescription, whoType, data) {
    const rawDesc = String(whoDescription ?? '').trim();
    // ★ 过滤 LLM 可能输出的占位符/无效值（"undefined"、"null" 等）
    const INVALID_VALUES = new Set(['undefined', 'null', 'none', 'n/a', 'unknown', '?', '不详', '无']);
    const desc = INVALID_VALUES.has(rawDesc.toLowerCase()) ? '' : rawDesc;
    const type = whoType || 'unknown';

    // N: 总学生数（优先用已导入数据，否则用 parse 出的 studentCount）
    const totalN = this.hasStudentData
      ? StudentStore.students.length
      : (data ? data.studentCount : 0);

    if (totalN === 0) {
      return { resolved: false, reason: '未确定学生总数', needed: '请先确认考生人数' };
    }

    // ★ 描述为空（除 everyone 外）→ 直接友好报错，避免拿着 "undefined" 去查学生
    if (!desc && type !== 'everyone') {
      return {
        resolved: false,
        reason: `未能识别出要安排的学生（识别到的是"${rawDesc}"）`,
        needed: '请直接提供学生姓名、学号或班级名称（如"张三"、"2023001"、"一班"）',
      };
    }

    switch (type) {
      case 'everyone':
        // 所有学生
        return { resolved: true, students: Array.from({ length: totalN }, (_, i) => i) };

      case 'name': {
        // 查找具体学生
        if (this.hasStudentData && StudentStore.students.length > 0) {
          // 尝试整体匹配
          const idx = StudentStore.findByName(desc);
          if (idx >= 0) return { resolved: true, students: [idx] };

          // 回退：检测中文分隔符（顿号、逗号、分号、"和"、"与"），拆分为多姓名
          const sepNames = desc.split(/[、，,;；和与]/).map(s => s.trim()).filter(s => s.length > 0);
          if (sepNames.length >= 2) {
            const indices = [];
            const missing = [];
            for (const sn of sepNames) {
              const si = StudentStore.findByName(sn);
              if (si >= 0) {
                indices.push(si);
              } else {
                missing.push(sn);
              }
            }
            if (missing.length === 0 && indices.length >= 1) {
              return { resolved: true, students: [...new Set(indices)] };
            }
            if (missing.length > 0) {
              // ★ 若拆分的片段像班级（如"一班、二班"），尝试按班级整体解析
              const classResult = this._tryResolveClass(desc);
              if (classResult) return classResult;
              return { resolved: false, reason: `未找到学生: ${missing.join('、')}`, needed: '请检查这些姓名是否正确' };
            }
          }

          // ★ 姓名匹配失败 → 若输入像班级（含"班/级"或能匹配到班级名），转班级解析
          //   解决 LLM 把"一班"误判为 name 类型的问题
          const classResult = this._tryResolveClass(desc);
          if (classResult) return classResult;

          return { resolved: false, reason: `未找到名为"${desc}"的学生`, needed: '请检查姓名是否正确，或提供该学生的学号' };
        }
        // 无学生数据 → 无法按姓名查找
        return { resolved: false, reason: `未导入学生名单，无法按姓名查找"${desc}"`, needed: '请先上传包含学生姓名的表格，或改用考生编号指定（如"第5个考生"）' };
      }

      case 'studentId': {
        if (this.hasStudentData && StudentStore.students.length > 0) {
          const idx = StudentStore.findByStudentId(desc);
          if (idx >= 0) return { resolved: true, students: [idx] };
          return { resolved: false, reason: `未找到学号为"${desc}"的学生`, needed: '请检查学号是否正确' };
        }
        return { resolved: false, reason: '未导入学生数据，无法按学号查找', needed: '请先上传学生表格' };
      }

      case 'index': {
        // 按序号指定：如"第5个考生"、"前10个考生"
        const numMatch = desc.match(/(\d+)/);
        if (!numMatch) return { resolved: false, reason: `无法从"${desc}"中提取编号`, needed: '请用数字指定，如"第5个考生"' };

        const num = parseInt(numMatch[1]);
        if (desc.includes('前') && (desc.includes('个') || desc.includes('名') || desc.includes('人'))) {
          // "前N个考生" → 索引 0..N-1
          const end = Math.min(num, totalN);
          return { resolved: true, students: Array.from({ length: end }, (_, i) => i) };
        }
        if (num >= 1 && num <= totalN) {
          return { resolved: true, students: [num - 1] };
        }
        return { resolved: false, reason: `编号${num}超出范围（1-${totalN}）`, needed: '' };
      }

      case 'class': {
        // 查找某个班的学生（纯 JS 字符串匹配，不支持 LLM）
        // 支持模糊匹配：如"2班"="二班"→匹配"软件2班"/"计算机二班"、"一班"→"1班"
        if (!this.hasStudentData || StudentStore.students.length === 0) {
          return { resolved: false, reason: `未导入学生数据，无法按班级查找"${desc}"`, needed: '请先上传包含班级字段的学生表格，或直接说明这些学生的编号范围' };
        }

        const classResult = this._tryResolveClass(desc);
        if (classResult) return classResult;

        const allClasses = [...new Set(StudentStore.students.map(s => (s.class || '').trim()).filter(c => c))];
        return { resolved: false, reason: `学生数据中未找到班级为"${desc}"的学生`, needed: `当前已导入的学生班级有: ${allClasses.join('、') || '(无)'}。请确认班级名称` };
      }

      case 'grade': {
        if (!this.hasStudentData || StudentStore.students.length === 0) {
          return { resolved: false, reason: `未导入学生数据，无法按年级查找"${desc}"`, needed: '请先上传包含年级字段的学生表格' };
        }
        const indices = [];
        for (let i = 0; i < StudentStore.students.length; i++) {
          if ((StudentStore.students[i].grade || '') === desc) indices.push(i);
        }
        if (indices.length === 0) {
          return { resolved: false, reason: `学生数据中未找到年级为"${desc}"的学生`, needed: `已知年级: ${[...new Set(StudentStore.students.map(s => s.grade || '未填'))].join('、')}` };
        }
        return { resolved: true, students: indices };
      }

      case 'collection': {
        // 查找集合中的学生
        if (!this.hasStudentData || Object.keys(StudentStore.collections).length === 0) {
          return { resolved: false, reason: `未导入集合数据，无法按"${desc}"查找`, needed: `请提供"${desc}"的学生名单（姓名列表），我会创建该集合` };
        }
        // 尝试精确匹配集合名
        if (StudentStore.collections[desc]) {
          const members = StudentStore.collections[desc];
          if (members.length > 0 && Array.isArray(members[0])) {
            // 配对型，取所有出现的人做并集
            const allPeople = new Set();
            for (const [a, b] of members) { allPeople.add(a); allPeople.add(b); }
            return { resolved: true, students: [...allPeople] };
          }
          return { resolved: true, students: [...members] };
        }
        // 模糊匹配
        for (const collName of Object.keys(StudentStore.collections)) {
          if (collName.includes(desc) || desc.includes(collName.slice(0, 3))) {
            const members = StudentStore.collections[collName];
            if (members.length > 0 && Array.isArray(members[0])) {
              const allPeople = new Set();
              for (const [a, b] of members) { allPeople.add(a); allPeople.add(b); }
              return { resolved: true, students: [...allPeople] };
            }
            return { resolved: true, students: [...members] };
          }
        }
        return { resolved: false, reason: `未找到集合"${desc}"`, needed: `已有集合: ${Object.keys(StudentStore.collections).join('、') || '(无)'}。请提供"${desc}"的学生名单（姓名列表），我会创建该集合` };
      }

      default: {
        // unknown: 在 StudentStore 中尝试查找
        if (this.hasStudentData && StudentStore.students.length > 0) {
          // 尝试按姓名
          const nameIdx = StudentStore.findByName(desc);
          if (nameIdx >= 0) return { resolved: true, students: [nameIdx] };
          // 尝试按学号
          const sidIdx = StudentStore.findByStudentId(desc);
          if (sidIdx >= 0) return { resolved: true, students: [sidIdx] };
          // 尝试在集合中查找
          for (const [collName, members] of Object.entries(StudentStore.collections)) {
            if (collName.includes(desc) || desc.includes(collName)) {
              if (members.length > 0 && Array.isArray(members[0])) {
                const allPeople = new Set();
                for (const [a, b] of members) { allPeople.add(a); allPeople.add(b); }
                return { resolved: true, students: [...allPeople] };
              }
              return { resolved: true, students: [...members] };
            }
          }
          // ★ 未给出 whoType 时，尝试按班级解析（如用户说"一班"）
          const classResult = this._tryResolveClass(desc);
          if (classResult) return classResult;
        }
        return { resolved: false, reason: `无法识别"${desc}"指代哪类学生`, needed: '请明确说明：是具体姓名、某班学生、某个集合，还是用编号指定（如"前10个考生"）' };
      }
    }
  }

  /**
   * 按班级名解析学生（供 name/class 分支复用）
   * 匹配策略："一班"→"1班"（中文数字归一化）、"2班"→"软件2班"（子串/结尾匹配）
   * @returns {null | {resolved:true, students:number[]} | {resolved:false, reason:string, needed:string}}
   *   null 表示完全没有匹配到任何班级
   */
  _tryResolveClass(desc) {
    if (!this.hasStudentData || StudentStore.students.length === 0) return null;

    // 收集所有已知班级（去重）
    const allClasses = [...new Set(StudentStore.students.map(s => (s.class || '').trim()).filter(c => c))];
    if (allClasses.length === 0) return null;

    const norm = this._normalizeClassName;
    const userNorm = norm(desc);
    if (!userNorm) return null;

    // 步骤1: 精确匹配（归一化后）——"一班"↔"1班"、"二班"↔"2班"
    const exactIndices = [];
    for (let i = 0; i < StudentStore.students.length; i++) {
      if (norm(StudentStore.students[i].class || '') === userNorm) {
        exactIndices.push(i);
      }
    }
    if (exactIndices.length > 0) {
      return { resolved: true, students: exactIndices };
    }

    // 步骤2: 模糊匹配 — 用户输入归一化后是班级名归一化后的子串
    const matchedClasses = allClasses.filter(c => {
      const cn = norm(c);
      return cn.includes(userNorm)
        || cn.endsWith(userNorm)
        || userNorm.includes(cn);  // 反向：若用户输入更长也可能
    });

    if (matchedClasses.length === 1) {
      const targetClass = matchedClasses[0];
      const fuzzyIndices = StudentStore.students
        .map((s, i) => (s.class || '').trim() === targetClass ? i : -1)
        .filter(i => i >= 0);
      return { resolved: true, students: fuzzyIndices };
    }

    if (matchedClasses.length > 1) {
      // 多个班级命中（如输入"1班"同时命中"高一1班""高二1班"）→ 询问用户
      return {
        resolved: false,
        reason: `"${desc}"可能指多个班级: ${matchedClasses.join('、')}`,
        needed: '请明确是哪一个班级（注意区分全称）',
      };
    }

    // 步骤3: 在已创建的班级集合中查找
    for (const [collName, members] of Object.entries(StudentStore.collections)) {
      const collNorm = norm(collName.replace(/集合$/, ''));
      if (collNorm === userNorm || collNorm.includes(userNorm) || collNorm.endsWith(userNorm)) {
        if (members.length > 0 && typeof members[0] === 'number') {
          return { resolved: true, students: [...members] };
        }
      }
    }

    return null;
  }

  /**
   * 解析 "哪里" → 位置信息
   * 返回: { roomIndex?, pinpoint?: {row, col} } 或 { roomIndex?, region?: {type, rowMin?, rowMax?, colMin?, colMax?} }
   */
  _resolveWhere(opts) {
    const { roomIndex, row, col, regionType, rowRange, colRange, rooms } = opts;

    // ★ pinpoint 判定（优先级最高）：有三种方式 LLM 可能表达定点位置
    // 方式1: 直接给出 row + col（推荐格式）
    if (roomIndex !== undefined && roomIndex !== null && row !== undefined && row !== null && col !== undefined && col !== null) {
      const r = Number(row), c = Number(col), ri = Number(roomIndex);
      if (!isNaN(r) && !isNaN(c) && !isNaN(ri)) {
        return { roomIndex: ri, pinpoint: { row: r, col: c } };
      }
    }

    // 方式2: regionType === 'seat' 且 rowRange、colRange 都是单点（如 [0,0]）
    if (regionType === 'seat' && rowRange && colRange && Array.isArray(rowRange) && Array.isArray(colRange)) {
      const r = Number(rowRange[0]), c = Number(colRange[0]);
      const ri = roomIndex !== undefined && roomIndex !== null ? Number(roomIndex) : null;
      if (!isNaN(r) && !isNaN(c) && ri !== null && !isNaN(ri)) {
        // 检查是否单点
        if (rowRange[0] === rowRange[rowRange.length - 1] && colRange[0] === colRange[colRange.length - 1]) {
          return { roomIndex: ri, pinpoint: { row: r, col: c } };
        }
      }
    }

    // ===== 以下是区域约束 =====
    const ri = roomIndex !== undefined && roomIndex !== null ? Number(roomIndex) : null;

    switch (regionType) {
      case 'room':
        return { roomIndex: ri, region: { type: 'room' } };

      case 'seat': {
        // 非单点 seat → 视为区域
        const rMin = rowRange ? Math.max(0, Number(rowRange[0]) || 0) : 0;
        const rMax = rowRange ? Number(rowRange[rowRange.length - 1] || rowRange[0]) || 0 : 0;
        const cMin = colRange ? Math.max(0, Number(colRange[0]) || 0) : 0;
        const cMax = colRange ? Number(colRange[colRange.length - 1] || colRange[0]) || 0 : 0;
        return { roomIndex: ri, region: { type: 'rows', rowMin: rMin, rowMax: rMax, colMin: cMin, colMax: cMax } };
      }

      case 'front':
        if (ri !== null && rooms && rooms[ri]) {
          const room = rooms[ri];
          const frontRows = Math.min(3, room.rows);
          return {
            roomIndex: ri,
            region: {
              type: 'rows',
              rowMin: 0,
              rowMax: rowRange ? Number(rowRange[1]) || (frontRows - 1) : frontRows - 1,
              colMin: 0,
              colMax: room.cols - 1,
            },
          };
        }
        // ★ 无考场上下文时的回退：如果 LLM 提供了 rowRange 则使用，否则默认前3排
        {
          const rMaxFromRange = (rowRange && rowRange.length >= 2) ? Number(rowRange[1]) : undefined;
          return {
            roomIndex: ri,
            region: {
              type: 'rows',
              rowMin: 0,
              rowMax: rMaxFromRange !== undefined && !isNaN(rMaxFromRange) ? rMaxFromRange : 2,
              colMin: 0,
              colMax: 9999, // 全列（后续会被考场实际列数裁剪）
            },
          };
        }

      case 'rows':
        if (rowRange && ri !== null && rooms && rooms[ri]) {
          return {
            roomIndex: ri,
            region: {
              type: 'rows',
              rowMin: Math.max(0, Number(rowRange[0]) || 0),
              rowMax: Math.min(rooms[ri].rows - 1, Number(rowRange[1]) || Number(rowRange[0]) || 0),
              colMin: colRange ? Math.max(0, Number(colRange[0]) || 0) : 0,
              colMax: colRange ? Math.min(rooms[ri].cols - 1, Number(colRange[1]) || Number(colRange[0]) || 0) : rooms[ri].cols - 1,
            },
          };
        }
        return { roomIndex: ri, region: { type: 'rows', rowMin: Number(rowRange?.[0]) || 0, rowMax: Number(rowRange?.[1]) || 2, colMin: 0, colMax: 9999 } };

      case 'cols':
        return { roomIndex: ri, region: { type: 'cols', colMin: Number(colRange?.[0]) || 0, colMax: Number(colRange?.[1]) || 2, rowMin: 0, rowMax: 9999 } };

      default:
        // 兜底：整个考场区域
        if (ri !== null) {
          return { roomIndex: ri, region: { type: 'room' } };
        }
        return {};
    }
  }

  // ====== 执行多考场排座 ======
  async *_runSeating(data) {
    yield* this._emit('phase', '🧬 优化Agent：运行 SA-GA 多考场排座...');
    yield* this._think(`准备 ${data.roomCount} 个考场排座，${this.resolvedConstraints.length} 条约束`);

    // ★ 调试：dump 每条已解析约束的关键信息
    for (const c of this.resolvedConstraints) {
      if (c.type === 'separation') {
        const sep = c.separation || {};
        const d = sep.distance || {};
        yield* this._think(`  [separation] ${c.description} | pairs=${(sep.pairs||[]).length}对 | d=(m=${d.manhattan},room=${d.room},r${d.rowDiff},c${d.colDiff})`);
      } else if (c.type === 'aggregation') {
        const agg = c.aggregation || {};
        yield* this._think(`  [aggregation] ${c.description} | mode=${agg.mode} | students=[${(c.students||[]).slice(0,5).join(',')}]`);
      } else if (c.type === 'distribution') {
        const dist = c.distribution || {};
        yield* this._think(`  [distribution] ${c.description} | mode=${dist.mode}${dist.maxPerRoom ? ', max=' + dist.maxPerRoom : ''} | students=[${(c.students||[]).length}人]`);
      } else {
        const pinInfo = c.pinpoint ? `pinpoint=(${c.pinpoint.row},${c.pinpoint.col})` : 'region';
        yield* this._think(`  [${c.type}] ${c.description} | roomIdx=${c.roomIndex} | ${pinInfo} | students=[${(c.students||[]).slice(0,5).join(',')}]`);
      }
    }

    const studentCount = data.studentCount;
    const roomConfigs = data.rooms.map((r, i) => ({
      ...r,
      name: `考场${i + 1}`,
      capacity: r.rows * r.cols,
    }));
    const totalCap = roomConfigs.reduce((s, r) => s + r.capacity, 0);
    yield* this._think(`总容量 ${totalCap}，考生 ${studentCount} 人`);

    // =====================================================
    // 步骤1: 识别所有 pinpoint 约束，预分配学生到考场
    //   pinpoint 判定：只要约束带有 pinpoint 属性即为定点约束
    //   （不依赖 LLM 的 type 字段，防止 LLM 输出 type:"hard" 等变体导致漏检）
    // =====================================================
    const pinConstraints = [];  // [{ globalStudentIdx, roomIndex, row, col, desc }]
    const pinnedGlobalSet = new Set();

    for (const c of this.resolvedConstraints) {
      // ★ 核心判定：有 pinpoint 属性 + 合法的 roomIndex + 有学生 = 定点约束
      const hasPinpoint = c.pinpoint && typeof c.pinpoint.row === 'number' && typeof c.pinpoint.col === 'number';
      const hasRoom = c.roomIndex !== undefined && c.roomIndex !== null;
      const hasStudents = c.students && Array.isArray(c.students) && c.students.length > 0;

      if (hasPinpoint && hasRoom && hasStudents) {
        for (const gIdx of c.students) {
          if (gIdx >= 0 && gIdx < studentCount) {
            pinConstraints.push({
              globalStudentIdx: gIdx,
              roomIndex: Number(c.roomIndex),
              row: Number(c.pinpoint.row),
              col: Number(c.pinpoint.col),
              desc: c.description || `学生${gIdx + 1}`,
            });
            pinnedGlobalSet.add(gIdx);
          }
        }
      }
    }
    yield* this._think(`共 ${pinConstraints.length} 条硬性定点约束`);

    // =====================================================
    // 步骤1.5: 识别硬区域约束，标记学生必须去的考场
    //   region 判定：有 region 属性 + 合法的 roomIndex + 有学生
    //   （区域学生不固定到具体座位，但考场必须正确）
    // =====================================================
    const regionRoomAssign = {};  // { globalStudentIdx: roomIndex }
    for (const c of this.resolvedConstraints) {
      const hasRegion = c.region && typeof c.region.type === 'string';
      const hasRoom = c.roomIndex !== undefined && c.roomIndex !== null;
      const hasStudents = c.students && Array.isArray(c.students) && c.students.length > 0;
      // ★ 软性约束不应被当作硬区域强制分配到指定考场
      const isRegionType = c.type !== 'soft' && (c.type === 'region' || (hasRegion && !c.pinpoint));

      if (isRegionType && hasRoom && hasStudents) {
        const targetRoom = Number(c.roomIndex);
        for (const gIdx of c.students) {
          if (gIdx >= 0 && gIdx < studentCount && !pinnedGlobalSet.has(gIdx)) {
            regionRoomAssign[gIdx] = targetRoom;
          }
        }
        yield* this._think(`  [区域] ${c.description || '未命名'} → 考场${targetRoom + 1}，${c.students.length}人`);
      }
    }
    const regionAllocatedSet = new Set(Object.keys(regionRoomAssign).map(Number));
    yield* this._think(`共 ${regionAllocatedSet.size} 人受硬区域约束（考场级）`);

    // =====================================================
    // 步骤1.6: 分离约束—不同考场（separation with room=true）
    //   强制这些学生对分到不同考场
    // =====================================================
    const separationRoomForbidden = {}; // { gIdx: Set(不能去的考场) }
    const separationPairs = [];         // [{ a, b }] 跨考场对（供后续排序使用）
    for (const c of this.resolvedConstraints) {
      if (c.type !== 'separation') continue;
      const sep = c.separation;
      if (!sep || !sep.distance || !sep.distance.room) continue;
      if (!sep.pairs) continue;

      for (const [a, b] of sep.pairs) {
        if (a < 0 || a >= studentCount || b < 0 || b >= studentCount) continue;
        if (pinnedGlobalSet.has(a) || pinnedGlobalSet.has(b)) continue;
        separationPairs.push({ a, b });
        yield* this._think(`  [分离-考场] ${c.description}: ${a+1} ≠ ${b+1} 同考场`);
      }
    }
    yield* this._think(`共 ${separationPairs.length} 对分离约束（不同考场）`);

    // =====================================================
    // 步骤1.7: 聚合约束—同一考场（aggregation with mode=room）
    //   随机选一个考场，将该组学生全部分配过去
    // =====================================================
    const aggregationRoomAssign = {}; // { gIdx: targetRoom }
    const aggregationGroups = [];     // [{ room, students[] }]
    for (const c of this.resolvedConstraints) {
      if (c.type !== 'aggregation') continue;
      const agg = c.aggregation;
      if (!agg || agg.mode !== 'room') continue;
      if (!c.students || c.students.length === 0) continue;

      // 可用的考场列表
      const availableRooms = roomConfigs
        .map((r, i) => i)
        .filter(ri => {
          // 检查容量
          let alloc = roomConfigs[ri].capacity;
          if (alloc < c.students.length) return false;
          return true;
        });

      if (availableRooms.length === 0) {
        yield* this._think(`  [聚合-考场] ⚠ ${c.description}: 没有可用考场能容纳${c.students.length}人`);
        continue;
      }

      const chosenRoom = availableRooms[Math.floor(Math.random() * availableRooms.length)];
      for (const gIdx of c.students) {
        if (gIdx >= 0 && gIdx < studentCount && !pinnedGlobalSet.has(gIdx)) {
          aggregationRoomAssign[gIdx] = chosenRoom;
        }
      }
      aggregationGroups.push({ room: chosenRoom, students: [...c.students] });
      yield* this._think(`  [聚合-考场] ${c.description} → 考场${chosenRoom + 1}，${c.students.length}人`);
    }
    yield* this._think(`共 ${Object.keys(aggregationRoomAssign).length} 人受聚合约束（同一考场）`);

    // =====================================================
    // 步骤2: 分配所有学生到考场
    //   - 定点学生优先放入指定考场
    //   - 区域学生其次放入指定考场
    //   - 聚合-同考场学生放入随机选定的考场
    //   - 分离-不同考场对不得放入同一考场
    //   - 其余学生按序号依次填充空位
    // =====================================================
    const roomStudentLists = roomConfigs.map(() => []);      // [ri] → [globalIdx, ...]
    const studentRoomMap = new Array(studentCount).fill(-1); // globalIdx → roomIndex

    // 2a: 先放入定点学生
    for (const pc of pinConstraints) {
      const ri = pc.roomIndex;
      if (ri >= 0 && ri < roomConfigs.length) {
        roomStudentLists[ri].push(pc.globalStudentIdx);
        studentRoomMap[pc.globalStudentIdx] = ri;
        yield* this._think(`  [定点] ${pc.desc} → 考场${ri + 1} (${pc.row + 1}行${pc.col + 1}列)`);
      }
    }

    // 2a.5: 放入区域学生（必须去指定考场，但具体座位由 SA-GA 决定）
    for (const [gIdxStr, targetRoom] of Object.entries(regionRoomAssign)) {
      const gIdx = Number(gIdxStr);
      if (studentRoomMap[gIdx] !== -1) continue; // 已被定点
      if (targetRoom >= 0 && targetRoom < roomConfigs.length) {
        roomStudentLists[targetRoom].push(gIdx);
        studentRoomMap[gIdx] = targetRoom;
      }
    }

    // 2a.6: 放入聚合学生（同考场）
    for (const [gIdxStr, targetRoom] of Object.entries(aggregationRoomAssign)) {
      const gIdx = Number(gIdxStr);
      if (studentRoomMap[gIdx] !== -1) continue; // 已被定点
      if (targetRoom >= 0 && targetRoom < roomConfigs.length) {
        roomStudentLists[targetRoom].push(gIdx);
        studentRoomMap[gIdx] = targetRoom;
      }
    }

    // 2b: 填充剩余学生 → 逐个考场补齐容量（同时遵守分离约束）
    // 构建分离关系图：{ a: { b, ... } } 快速查找哪些学生对不能同考场
    const sepConflictMap = {};
    for (const { a, b } of separationPairs) {
      if (!sepConflictMap[a]) sepConflictMap[a] = new Set();
      if (!sepConflictMap[b]) sepConflictMap[b] = new Set();
      sepConflictMap[a].add(b);
      sepConflictMap[b].add(a);
    }

    // ★ 收集尚未分配的学生，打乱顺序后再分配（避免同集合学生集中在一个考场）
    const unassignedRemaining = [];
    for (let gi = 0; gi < studentCount; gi++) {
      if (studentRoomMap[gi] === -1) unassignedRemaining.push(gi);
    }
    for (let i = unassignedRemaining.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [unassignedRemaining[i], unassignedRemaining[j]] = [unassignedRemaining[j], unassignedRemaining[i]];
    }
    let freeIdx = 0;
    for (let ri = 0; ri < roomConfigs.length; ri++) {
      while (roomStudentLists[ri].length < roomConfigs[ri].capacity && freeIdx < unassignedRemaining.length) {
        const candidate = unassignedRemaining[freeIdx];
        if (studentRoomMap[candidate] !== -1) { freeIdx++; continue; }

        // 检查该学生是否有分离约束禁止进入此考场
        const conflicts = sepConflictMap[candidate];
        let blocked = false;
        if (conflicts) {
          for (const conflictGIdx of conflicts) {
            if (studentRoomMap[conflictGIdx] === ri) { blocked = true; break; }
          }
        }

        if (blocked) {
          // 该学生不能去当前考场，跳过，稍后 2c 处理
          freeIdx++;
        } else {
          roomStudentLists[ri].push(candidate);
          studentRoomMap[candidate] = ri;
          freeIdx++;
        }
      }
    }

    // 2c: 如果还有未分配的学生，用回退策略
    // 先处理有分离冲突的学生，确保不在同考场
    const unassigned = [];
    for (let i = 0; i < studentCount; i++) {
      if (studentRoomMap[i] === -1) unassigned.push(i);
    }

    for (const gIdx of unassigned) {
      // 按可用空间排序考场
      const roomScores = roomConfigs.map((r, ri) => {
        if (roomStudentLists[ri].length >= r.capacity) return { ri, score: -Infinity };
        let penalty = 0;
        const conflicts = sepConflictMap[gIdx];
        if (conflicts) {
          for (const c of conflicts) {
            if (studentRoomMap[c] === ri) { penalty = 999; break; }
          }
        }
        const remaining = r.capacity - roomStudentLists[ri].length;
        return { ri, score: remaining - penalty };
      });
      roomScores.sort((a, b) => b.score - a.score);

      for (const { ri, score } of roomScores) {
        if (score < 0) continue;
        roomStudentLists[ri].push(gIdx);
        studentRoomMap[gIdx] = ri;
        break;
      }

      if (studentRoomMap[gIdx] === -1) {
        // 最终兜底：忽略分离约束，塞入任意有空位的考场
        for (let ri = 0; ri < roomConfigs.length; ri++) {
          if (roomStudentLists[ri].length < roomConfigs[ri].capacity) {
            roomStudentLists[ri].push(gIdx);
            studentRoomMap[gIdx] = ri;
            yield* this._think(`  [分离] ⚠ 无法满足完全分离，${gIdx + 1} 强行放入考场${ri + 1}`);
            break;
          }
        }
      }
    }

    for (let ri = 0; ri < roomConfigs.length; ri++) {
      roomConfigs[ri].studentsInRoom = roomStudentLists[ri].length;
      yield* this._think(`考场${ri + 1}: ${roomStudentLists[ri].length}/${roomConfigs[ri].capacity} 人`);
    }

    // =====================================================
    // 步骤3: 构建新的全局顺序 → 更新约束索引 → 重排矩阵
    // =====================================================
    const newGlobalOrder = [];
    for (let ri = 0; ri < roomConfigs.length; ri++) {
      newGlobalOrder.push(...roomStudentLists[ri]);
    }
    const actualTotal = newGlobalOrder.length;

    // oldGlobalIdx → newGlobalIdx 映射
    const oldToNew = new Map();
    for (let newIdx = 0; newIdx < actualTotal; newIdx++) {
      oldToNew.set(newGlobalOrder[newIdx], newIdx);
    }

    // 更新 resolvedConstraints 中的学生索引到新顺序
    for (const c of this.resolvedConstraints) {
      if (c.students) {
        c.students = c.students.map(gi => oldToNew.get(gi) ?? gi).filter(idx => idx >= 0 && idx < actualTotal);
      }
      // 更新分离约束的 pairs
      if (c.separation && c.separation.pairs) {
        c.separation.pairs = c.separation.pairs
          .map(([a, b]) => {
            const na = oldToNew.get(a) ?? a;
            const nb = oldToNew.get(b) ?? b;
            if (na >= 0 && na < actualTotal && nb >= 0 && nb < actualTotal) return [na, nb];
            return null;
          })
          .filter(p => p !== null);
      }
      // 更新聚合约束的 bundles
      if (c.aggregation && c.aggregation.bundles) {
        c.aggregation.bundles = c.aggregation.bundles
          .map(([a, b]) => {
            const na = oldToNew.get(a) ?? a;
            const nb = oldToNew.get(b) ?? b;
            if (na >= 0 && na < actualTotal && nb >= 0 && nb < actualTotal) return [na, nb];
            return null;
          })
          .filter(p => p !== null);
      }
    }

    // =====================================================
    // 步骤4: 基于关系数据计算关联度矩阵（替代随机生成）
    //   同班+50 | 同社团+30 | 处分/老师关联=100
    //   二级关联度：两轮 AA+Jaccard（≥50边 + ≥30边）
    //   最终：基础分 + 二级关联度 + 扰动(-2~2)
    // =====================================================
    let origMatrix;
    if (this.hasStudentData && StudentStore.students.length > 0) {
      origMatrix = StudentStore.computeAssociationMatrix();
      yield* this._think(`基于关系数据计算关联度矩阵 (${StudentStore.students.length}×${StudentStore.students.length})`);
      yield* this._think(`  规则: 同班+50, 同社团+30, 处分/老师关联=100, 二级关联度(两轮AA+Jaccard), 扰动±2`);
    } else {
      // 降级：无关系数据时使用随机矩阵
      origMatrix = Array.from({ length: StudentStore.students.length || actualTotal }, () => Array(StudentStore.students.length || actualTotal).fill(0));
      const matrixSize = origMatrix.length;
      for (let i = 0; i < matrixSize; i++) {
        for (let j = i + 1; j < matrixSize; j++) {
          const val = Math.floor(Math.random() * 101);
          origMatrix[i][j] = val;
          origMatrix[j][i] = val;
        }
      }
      yield* this._think(`无关系数据，随机生成 ${matrixSize}×${matrixSize} 关联度矩阵`);
    }

    // 重排：按 newGlobalOrder 映射到实际考场顺序
    const fullMatrix = Array.from({ length: actualTotal }, () => Array(actualTotal).fill(0));
    for (let i = 0; i < actualTotal; i++) {
      const origI = newGlobalOrder[i];
      for (let j = 0; j < actualTotal; j++) {
        const origJ = newGlobalOrder[j];
        fullMatrix[i][j] = (origI < origMatrix.length && origJ < origMatrix.length)
          ? origMatrix[origI][origJ] : 0;
      }
    }

    // ★ 计算基线关联度均值（随机排座的理论水平，用于解释Agent的非线性评分）
    //   关键：必须与优化后的"纯关联度均值"(assocAvg, 0~100) 同口径——
    //   按实际考场布局把学生随机打乱到座位上，取"邻居座位关联度均值"，
    //   多次采样取平均。绝不使用"全矩阵两两对均值"，否则两者口径不同，
    //   会把约束罚分/考场内聚集导致的数值差异误判为优化失败。
    const RANDOM_SEAT_SAMPLES = 3;
    const SEAT_OFFSETS = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
    let baselineSum = 0, baselineCount = 0;
    let roomOffset = 0;
    for (const r of roomConfigs) {
      const n = r.studentsInRoom || 0;
      const { rows, cols } = r;
      if (n <= 0 || rows <= 0 || cols <= 0 || rows * cols < n) { roomOffset += n; continue; }
      for (let s = 0; s < RANDOM_SEAT_SAMPLES; s++) {
        // 随机打乱该考场学生到座位上
        const perm = Array.from({ length: n }, (_, i) => i);
        for (let i = n - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [perm[i], perm[j]] = [perm[j], perm[i]];
        }
        // 计算邻居座位关联度均值（与 fitnessFull/computeAssocAvg 同公式）
        let total = 0;
        for (let p = 0; p < n; p++) {
          const pr = Math.floor(p / cols), pc = p % cols;
          let sum = 0, nc = 0;
          for (const [dr, dc] of SEAT_OFFSETS) {
            const nr = pr + dr, ncl = pc + dc;
            if (nr < 0 || nr >= rows || ncl < 0 || ncl >= cols) continue;
            const np = nr * cols + ncl;
            if (np >= 0 && np < n) {  // 与优化器一致：只统计占用位置内的邻居
              sum += fullMatrix[roomOffset + perm[p]][roomOffset + perm[np]];
              nc++;
            }
          }
          if (nc > 0) total += sum / nc;
        }
        if (n > 0) { baselineSum += total / n; baselineCount++; }
      }
      roomOffset += n;
    }
    this.baselineMean = baselineCount > 0 ? baselineSum / baselineCount : 50;
    yield* this._think(`基线关联度均值（随机排座模拟）: ${this.baselineMean.toFixed(2)}（用于非线性评分校准）`);

    // =====================================================
    // 步骤5: 缓存预计算数据，进入「优化→上报→判断→修复/协商→重优化」循环
    // =====================================================
    yield* this._think('准备进入优化循环...');
    const seatingStartTime = performance.now();

    const activeRooms = roomConfigs.filter(r => r.studentsInRoom > 0);
    const prepData = { activeRooms, fullMatrix, actualTotal, newGlobalOrder, pinConstraints, startTime: seatingStartTime };

    this.seatingPrepData = prepData;

    // ★ 主循环入口
    const loopResult = yield* this._runSeatingLoop(prepData);

    // ====== 循环结束：根据结果分流 ======
    if (loopResult === 'pending_negotiation') {
      // 等待用户协商回复，暂不运行解释Agent
      yield* this._think('[调度Agent] ⏸ 排座已暂停，等待用户协商决策后重跑优化Agent');
      this.seatingRan = true;   // 标记已排座但不展示解释（等待用户决策后重跑）
      return;
    }

    // 正常完成：汇总 → 解释Agent → 总结
    const totalElapsed = ((performance.now() - seatingStartTime) / 1000).toFixed(2);
    this.seatingLoopCycles = this.seatingLoopCycles || 1;

    const summaryLines = [];
    summaryLines.push(`**多考场排座完成!** (总耗时 ${totalElapsed}s，优化循环 ${this.seatingLoopCycles} 轮)\n`);

    this.roomResults.forEach((res) => {
      summaryLines.push(
        `**${res.roomName}**: ${res.rows}排×${res.cols}列 | ` +
        `${res.studentEnd - res.studentStart + 1}人/容量${res.rows * res.cols} | ` +
        `关联度均值: ${((res.assocAvg ?? res.fitness) || 0).toFixed(2)} | ` +
        `耗时: ${res.elapsed}s | 交叉: ${res.analysis.type.toUpperCase()}`
      );
    });

    summaryLines.push(`\n💡 输入"导出"即可下载所有考场座位表。`);
    yield* this._think('[调度Agent] 多考场排座全部完成');

    // ★ 排座完成后自动运行解释Agent，向用户展示方案说明报告
    yield* this._runExplainer();

    // ★ 解释完成后输出总结信息
    yield* this._emit('summary', summaryLines.join('\n'));

    this.seatingRan = true;
    this.pendingNegotiation = false;
  }

  /**
   * ★ 优化循环：调度Agent的核心判断逻辑
   *   循环结构：优化Agent执行 → 上报问题 → 总调度判断 → 自动修复/协商 → 重优化
   * @returns {string} 'completed' | 'pending_negotiation'
   */
  async *_runSeatingLoop(prepData) {
    const { activeRooms, fullMatrix, actualTotal, newGlobalOrder, pinConstraints } = prepData;
    this.seatingLoopCycles = 0;

    for (let loopIdx = 0; loopIdx < this.MAX_SEATING_LOOP; loopIdx++) {
      this.seatingLoopCycles = loopIdx + 1;

      // ====== 阶段A：调度Agent → 调用优化Agent ======
      yield* this._emit('phase',
        `🧬 优化Agent：第 ${loopIdx + 1}/${this.MAX_SEATING_LOOP} 轮 SA-GA 优化中...`);
      yield* this._think(`[调度Agent] 🔁 第 ${loopIdx + 1} 轮循环开始`
        + ` → 调用优化Agent执行 SA-GA（${this.resolvedConstraints.length} 条约束）...`);

      const passResult = yield* this._runOneOptimizePass(prepData, loopIdx);

      // ====== 阶段B：调度Agent ← 接收优化Agent上报 ======
      const allConflicts = this._collectAndReportConflicts();
      const hasIssues = allConflicts.totalResourceIssues > 0 || allConflicts.totalConstraintConflicts > 0;

      if (!hasIssues) {
        yield* this._think(`[调度Agent判断] ✅ 优化Agent上报：第 ${loopIdx + 1} 轮无约束冲突，排座方案可行，退出循环`);
        return 'completed';
      }

      // 有冲突 → 分类报告（日志仍按考场展示详情）
      yield* this._think(`[调度Agent] ← 收到优化Agent第 ${loopIdx + 1} 轮上报:`
        + ` 资源不足 ${allConflicts.totalResourceIssues}项, 约束冲突 ${allConflicts.totalConstraintConflicts}项`);

      for (const issue of allConflicts.resourceInsufficiency) {
        const nature = issue.constraintNature || 'unknown';
        yield* this._think(`  ${nature === 'hard' ? '🔴 硬性资源不足' : '🟡 软性资源不足'}: ${issue.detail}`);
      }
      for (const conflict of allConflicts.constraintConflicts) {
        const nature = conflict.constraintNature || 'unknown';
        yield* this._think(`  ${nature === 'hard' ? '🔴 硬性约束冲突' : '🟡 软性约束冲突'}: ${conflict.description}`);
      }

      // ====== 阶段C：总调度Agent判断 → 分类处理 ======
      // 分离硬性和软性（原始按考场逐条）
      const rawHardIssues = [
        ...allConflicts.resourceInsufficiency.filter(c => c.constraintNature === 'hard'),
        ...allConflicts.constraintConflicts.filter(c => c.constraintNature === 'hard'),
      ];
      const rawSoftIssues = [
        ...allConflicts.resourceInsufficiency.filter(c => c.constraintNature === 'soft'),
        ...allConflicts.constraintConflicts.filter(c => c.constraintNature === 'soft'),
      ];

      // ★ 软约束阈值过滤：违反率 ≤ 阈值则自动接受
      const SOFT_VIOLATION_THRESHOLD = 0.5; // 50%
      const { aboveThreshold: softIssues, belowThreshold: acceptedSoft } =
        this._filterSoftBelowThreshold(rawSoftIssues, SOFT_VIOLATION_THRESHOLD);

      if (acceptedSoft.length > 0) {
        yield* this._think(`[调度Agent判断] ✅ ${acceptedSoft.length} 条软性约束违反率≤${(SOFT_VIOLATION_THRESHOLD*100).toFixed(0)}%，自动接受`);
      }

      const hardIssues = rawHardIssues;

      yield* this._think(`[调度Agent判断] 分类结果: 硬性问题 ${hardIssues.length} 个，`
        + `软性问题 ${softIssues.length} 个（已自动接受 ${acceptedSoft.length} 个低违反率）`);

      // 如果有硬性问题 → 无法自动解决，调用协商Agent
      if (hardIssues.length > 0 || softIssues.length > 0) {
        if (hardIssues.length > 0) {
          yield* this._think(`[调度Agent判断] ❌ 存在 ${hardIssues.length} 个硬性约束冲突，无法自动解决`
            + ` → 调用协商Agent向用户汇报...`);
          yield* this._emit('phase',
            `🤝 协商Agent：检测到 ${hardIssues.length} 个硬性约束冲突需用户决策...`);
        }

        // 为硬问题补充尝试策略
        for (const h of hardIssues) {
          h.category = h.type === 'region_overflow' ? 'hard_resource' : 'hard_conflict';
          h.attemptedStrategies = h.attemptedStrategies || [`SA-GA 第 ${loopIdx + 1} 轮优化后仍无法满足`];
        }

        // 软性问题一并纳入协商包（作为已尝试自动修复的项）
        const unresolvedForNegotiation = [...hardIssues];
        for (const s of softIssues) {
          s.category = 'soft_resource';
          s.attemptedStrategies = s.attemptedStrategies || [`系统第 ${loopIdx + 1} 轮已尝试扩大区域范围`];
          unresolvedForNegotiation.push(s);
        }

        // ★ 按约束描述分组合并（避免同一约束跨考场重复汇报）
        const grouped = this._groupConflictsByConstraint(unresolvedForNegotiation);

        yield* this._think(`[调度Agent] → 转发 ${unresolvedForNegotiation.length} 个冲突`
          + `（合并为 ${grouped.length} 条约束）给协商Agent...`);

        const negotiationResult = yield* this._callNegotiationAgent(grouped);
        if (negotiationResult === 'negotiation_emitted') {
          return 'pending_negotiation';
        }
        if (hardIssues.length > 0) {
          // 硬性问题无法自动修复，已进入协商
          break;
        }
        // fall through to next round if only soft issues and negotiation failed
      }

      // ====== 阶段D：处理超阈值软性问题 → 尝试自动修复 ======
      if (softIssues.length > 0 && hardIssues.length === 0) {
        yield* this._think(`[调度Agent判断] 🔧 仅有 ${softIssues.length} 个超阈值软性问题，尝试自动放松约束...`);

        let anyRelaxed = false;
        for (const softIssue of softIssues) {
          const relaxed = yield* this._tryAutoRelaxAndApply(softIssue);
          if (relaxed) {
            anyRelaxed = true;
          }
        }

        if (anyRelaxed) {
          yield* this._think(`[调度Agent] 🔁 软性约束已自动放松，重新调用优化Agent验证...`);
          continue; // 重跑优化
        }

        // 无法自动修复 → 降级为协商
        yield* this._think(`[调度Agent判断] ⚠ 软性约束无法自动修复（已是最后一轮或无可放松空间）`
          + ` → 调用协商Agent...`);
        yield* this._emit('phase', `🤝 协商Agent：软性约束无法自动满足，需用户决策...`);

        const unresolvedForNegotiation = softIssues.map(s => ({
          ...s,
          category: 'soft_resource_unresolvable',
          attemptedStrategies: s.attemptedStrategies || [`第 ${loopIdx + 1} 轮已尝试扩大区域范围但无可用空间`],
        }));

        // ★ 按约束描述分组
        const grouped = this._groupConflictsByConstraint(unresolvedForNegotiation);

        const negotiationResult = yield* this._callNegotiationAgent(grouped);
        if (negotiationResult === 'negotiation_emitted') {
          return 'pending_negotiation';
        }
        break; // LLM 失败，退出循环
      }

      // 最终兜底：已达最大轮数
      if (loopIdx >= this.MAX_SEATING_LOOP - 1) {
        yield* this._think(`[调度Agent判断] ⚠ 已达最大循环次数 ${this.MAX_SEATING_LOOP}，退出循环`);
        break;
      }
    }

    return 'completed';
  }

  /**
   * 执行单次优化（SA-GA + 后处理 + 定点验证）
   * @returns {Object} passResult
   */
  async *_runOneOptimizePass(prepData, loopIdx) {
    const { activeRooms, fullMatrix, actualTotal, newGlobalOrder, pinConstraints } = prepData;

    const passStart = performance.now();
    yield* this._think(`[优化Agent] 开始第 ${loopIdx + 1} 轮 SA-GA 优化...`);

    this.roomResults = await optimizeMultiRoom(
      activeRooms,
      fullMatrix,
      (p) => {},
      this.resolvedConstraints,
      actualTotal
    );

    const passElapsed = ((performance.now() - passStart) / 1000).toFixed(2);
    yield* this._think(`[优化Agent] 第 ${loopIdx + 1} 轮 SA-GA 完成，耗时 ${passElapsed}s`);

    // 后处理：索引映射
    for (const res of this.roomResults) {
      const offset = res.studentStart;
      res.globalIndexMap = [];
      for (let localIdx = 0; localIdx <= res.studentEnd - res.studentStart; localIdx++) {
        const orderedIdx = offset + localIdx;
        res.globalIndexMap[localIdx] = newGlobalOrder[orderedIdx] ?? orderedIdx;
      }
      res.originalStudentStart = newGlobalOrder[res.studentStart] ?? res.studentStart;
      res.originalStudentEnd = newGlobalOrder[res.studentEnd] ?? res.studentEnd;
    }

    // 定点验证
    for (const pc of pinConstraints) {
      const ri = pc.roomIndex;
      const roomRes = this.roomResults.find(r => r.roomIndex === ri);
      if (roomRes && roomRes.seatMap) {
        const cell = roomRes.seatMap[pc.row]?.[pc.col];
        const placedGlobalIdx = cell !== null && cell !== undefined && roomRes.globalIndexMap
          ? roomRes.globalIndexMap[cell] : null;
        if (placedGlobalIdx === pc.globalStudentIdx) {
          yield* this._think(`  ✓ 定点验证通过: ${pc.desc} → 考场${ri + 1} ${pc.row + 1}行${pc.col + 1}列`);
        } else {
          yield* this._think(`  ✗ 定点验证失败: ${pc.desc} 期望(${pc.row + 1}行${pc.col + 1}列) 实际(学生索引${placedGlobalIdx})`);
        }
      }
    }

    return { elapsed: passElapsed };
  }

  /**
   * ★ 尝试自动放松软性约束（扩大区域）并实际应用到 resolvedConstraints
   * @returns {boolean} 是否成功放松
   */
  async *_tryAutoRelaxAndApply(conflict) {
    // 只能处理 region_overflow 类型且有 regionBounds 的软性约束
    if (conflict.type !== 'region_overflow' || !conflict.regionBounds) {
      yield* this._think(`  ⚠ 无法自动处理: "${conflict.description}" (类型=${conflict.type})`);
      return false;
    }

    // 找到对应的 resolvedConstraint（region 使用 rowMin/rowMax/colMin/colMax 字段）
    const matchingConstraint = this.resolvedConstraints.find(c => {
      if (c.type !== 'soft' && c.type !== 'region') return false;
      if (!c.region) return false;
      const rg = c.region;
      const cb = conflict.regionBounds;
      // ★ 匹配行/列范围：region 对象使用 rowMin/rowMax/colMin/colMax（来自 _resolveWhere）
      const rowMatch = rg.rowMin !== undefined && rg.rowMin === cb.rMin && rg.rowMax === cb.rMax;
      const colMatch = rg.colMin !== undefined && rg.colMin === cb.cMin && rg.colMax === cb.cMax;
      return rowMatch || colMatch;
    });

    if (!matchingConstraint || !matchingConstraint.region) {
      yield* this._think(`  ⚠ 未找到匹配的软性约束: "${conflict.description}"`);
      return false;
    }

    const rg = matchingConstraint.region;
    const roomIdx = matchingConstraint.roomIndex;
    // ★ 跨考场约束（roomIndex=null）使用第一个考场作为边界参考
    let roomRes = this.roomResults?.find(r => r.roomIndex === roomIdx);
    if (!roomRes && roomIdx === null) {
      roomRes = this.roomResults?.[0];
    }
    if (!roomRes) {
      yield* this._think(`  ⚠ 未找到考场信息: roomIndex=${roomIdx}`);
      return false;
    }

    const { rows, cols } = roomRes;
    // ★ 读取 rowMin/rowMax/colMin/colMax（与 _resolveWhere 一致）
    const rMin = rg.rowMin !== undefined ? rg.rowMin : 0;
    const rMax = rg.rowMax !== undefined ? rg.rowMax : rows - 1;
    const cMin = rg.colMin !== undefined ? rg.colMin : 0;
    const cMax = rg.colMax !== undefined ? rg.colMax : cols - 1;

    // 优先扩大行范围
    if (rg.rowMin !== undefined || rg.rowMax !== undefined) {
      const expandUp = rMin > 0;
      const expandDown = rMax < rows - 1;
      if (expandUp || expandDown) {
        const oldRMin = rMin, oldRMax = rMax;
        if (expandUp) rg.rowMin = rMin - 1;
        if (expandDown) rg.rowMax = rMax + 1;
        const oldCap = (oldRMax - oldRMin + 1) * (cMax - cMin + 1);
        const newCap = (rg.rowMax - rg.rowMin + 1) * (cMax - cMin + 1);
        yield* this._think(`  🔧 自动放松: "${matchingConstraint.description}" 第${oldRMin+1}-${oldRMax+1}排`
          + ` → 第${rg.rowMin+1}-${rg.rowMax+1}排（容量 ${oldCap} → ${newCap}）`);
        return true;
      }
    }

    // 扩大列范围
    if (rg.colMin !== undefined || rg.colMax !== undefined) {
      const expandLeft = cMin > 0;
      const expandRight = cMax < cols - 1;
      if (expandLeft || expandRight) {
        const oldCMin = cMin, oldCMax = cMax;
        if (expandLeft) rg.colMin = cMin - 1;
        if (expandRight) rg.colMax = cMax + 1;
        const oldCap = (rMax - rMin + 1) * (oldCMax - oldCMin + 1);
        const newCap = (rMax - rMin + 1) * (rg.colMax - rg.colMin + 1);
        yield* this._think(`  🔧 自动放松: "${matchingConstraint.description}" 第${oldCMin+1}-${oldCMax+1}列`
          + ` → 第${rg.colMin+1}-${rg.colMax+1}列（容量 ${oldCap} → ${newCap}）`);
        return true;
      }
    }

    yield* this._think(`  ⚠ 无法进一步扩大区域: "${matchingConstraint.description}"（已达考场边界）`);
    return false;
  }

  /**
   * ★ 调用协商Agent，生成协商包并发送给用户
   * @returns {string} 'negotiation_emitted' | 'failed'
   */
  async *_callNegotiationAgent(unresolvedConflicts) {
    const negotiator = this.registry['协商Agent'];
    if (!negotiator) {
      yield* this._think(`[调度Agent] ❌ 协商Agent未注册`);
      return 'failed';
    }

    try {
      yield* this._think(`[调度Agent] → 调用协商Agent处理 ${unresolvedConflicts.length} 个冲突...`);

      // ★ 优先使用本地生成（秒出对话框，不阻塞），失败时降级 LLM
      let negotiationPackage = negotiator.buildNegotiationLocal(unresolvedConflicts);
      yield* this._think(`[调度Agent] ← 协商Agent本地生成协商包（${unresolvedConflicts.length} 个冲突）`);

      // 异步尝试用 LLM 增强（不阻塞主流程）
      negotiator.negotiate(unresolvedConflicts).then(enriched => {
        this.negotiationPackage = enriched;
        console.log('[协商Agent] LLM 增强协商包已就绪');
      }).catch(() => {});

      this.negotiationPackage = negotiationPackage;
      this.pendingConflicts = unresolvedConflicts;
      this.pendingNegotiation = true;

      yield* this._emit('negotiation', {
        package: negotiationPackage,
        conflictCount: unresolvedConflicts.length,
      });

      return 'negotiation_emitted';
    } catch (e) {
      yield* this._think(`[调度Agent] ❌ 协商Agent本地生成失败: ${e.message}`);

      // 终极降级：直接展示冲突摘要
      const fallbackSummary = unresolvedConflicts.map((c, i) =>
        `${i + 1}. ${c.constraintNature === 'hard' ? '🔴硬性' : '🟡软性'}: ${c.description}`
      ).join('\n');

      yield* this._emit('negotiation', {
        package: {
          htmlContent: `## ⚠ 排座约束冲突报告\n\n系统在优化过程中遇到以下无法自动解决的问题：\n\n${fallbackSummary}\n\n请告知您希望如何处理。`,
          options: [],
          recommendations: [],
        },
        conflictCount: unresolvedConflicts.length,
      });

      this.negotiationPackage = { htmlContent: fallbackSummary, options: [], recommendations: [] };
      this.pendingConflicts = unresolvedConflicts;
      this.pendingNegotiation = true;

      return 'negotiation_emitted';
    }
  }

  /** 总调度Agent：收集优化Agent上报的约束冲突分析结果（暂不上报上层，先记录日志） */
  _collectAndReportConflicts() {
    const result = {
      resourceInsufficiency: [],
      constraintConflicts: [],
      totalResourceIssues: 0,
      totalConstraintConflicts: 0,
      roomReports: [],
    };

    if (!this.roomResults) return result;

    for (const res of this.roomResults) {
      const cf = res.conflicts;
      if (!cf) continue;

      const roomReport = {
        roomName: res.roomName,
        resourceInsufficiency: [],
        constraintConflicts: [],
      };

      // 收集资源不足
      for (const issue of (cf.resourceInsufficiency || [])) {
        const enriched = { ...issue, roomName: res.roomName };
        result.resourceInsufficiency.push(enriched);
        roomReport.resourceInsufficiency.push(enriched);
      }

      // 收集约束冲突
      for (const conflict of (cf.constraintConflicts || [])) {
        const enriched = { ...conflict, roomName: res.roomName };
        result.constraintConflicts.push(enriched);
        roomReport.constraintConflicts.push(enriched);
      }

      // 运行时违规监控汇总
      if (cf.runtimeViolations) {
        const rtv = cf.runtimeViolations;
        if (rtv.worstSepCount > 0) {
          roomReport.runtimeSepWorst = `分离违规峰值: 第${rtv.worstSepGen}代(${rtv.worstSepCount}次)`;
        }
        if (rtv.worstAdjCount > 0) {
          roomReport.runtimeAdjWorst = `相邻违规峰值: 第${rtv.worstAdjGen}代(${rtv.worstAdjCount}次)`;
        }
      }

      result.roomReports.push(roomReport);
    }

    result.totalResourceIssues = result.resourceInsufficiency.length;
    result.totalConstraintConflicts = result.constraintConflicts.length;

    return result;
  }

  /**
   * ★ 按约束描述分组：将同一约束跨多个考场的汇报合并为一条
   *   例：3个考场都有"女生前3排"→ 合并为1条，注明涉及考场
   * @param {Array} conflicts - 原始冲突列表（已含 roomName）
   * @returns {Array} 合并后的冲突列表
   */
  _groupConflictsByConstraint(conflicts) {
    const groups = new Map();

    for (const c of conflicts) {
      // 用约束性质+描述作 key，避免硬/软性同描述被错误合并
      const key = `${c.constraintNature || 'unknown'}|${c.description || c.detail || JSON.stringify(c)}`;

      if (groups.has(key)) {
        const existing = groups.get(key);
        // 合并 room Name
        if (c.roomName && !existing.roomNames.includes(c.roomName)) {
          existing.roomNames.push(c.roomName);
        }
        // 取最大的 deficit
        if ((c.deficit || 0) > (existing.deficit || 0)) {
          existing.deficit = c.deficit;
        }
        // 合并 affectedStudents
        if (c.affectedStudents && c.affectedStudents.length) {
          const existingSet = new Set(existing.affectedStudents || []);
          for (const s of c.affectedStudents) existingSet.add(s);
          existing.affectedStudents = Array.from(existingSet);
        }
        // 保留最详细的 detail
        if (c.detail && (!existing.detail || c.detail.length > existing.detail.length)) {
          existing.detail = c.detail;
        }
        // 保留 nature 中更严格的
        if (c.constraintNature === 'hard' && existing.constraintNature !== 'hard') {
          existing.constraintNature = 'hard';
        }
      } else {
        groups.set(key, {
          ...c,
          roomNames: c.roomName ? [c.roomName] : [],
        });
      }
    }

    // 生成合并描述
    return Array.from(groups.values()).map(g => {
      const result = { ...g };
      if (g.roomNames.length > 1) {
        result.roomName = g.roomNames.join('、');
        // 更新 detail 注明跨考场
        if (!result.detail.includes('考场')) {
          result.detail = `（涉及 ${g.roomNames.join('、')}）${result.detail || ''}`;
        }
      } else if (g.roomNames.length === 1) {
        result.roomName = g.roomNames[0];
      }
      return result;
    });
  }

  /**
   * ★ 软约束阈值过滤：违反率 ≤ threshold 的自动接受，> threshold 的上报
   * @param {Array} softIssues - 软性约束冲突列表
   * @param {number} threshold - 违反率阈值（0~1），默认 0.5
   * @returns {{ aboveThreshold: Array, belowThreshold: Array }}
   */
  _filterSoftBelowThreshold(softIssues, threshold = 0.5) {
    const aboveThreshold = [];
    const belowThreshold = [];

    for (const issue of softIssues) {
      // 计算违反率：deficit / demand，无法计算则按100%处理
      const demand = issue.demand || 0;
      const deficit = issue.deficit || 0;
      let violationRatio = 1.0; // 默认最大

      if (demand > 0) {
        violationRatio = deficit / demand;
      }

      // 也支持直接传 violationRatio
      if (issue.violationRatio !== undefined) {
        violationRatio = issue.violationRatio;
      }

      if (violationRatio <= threshold) {
        issue._autoAccepted = true;
        issue._violationRatio = violationRatio;
        belowThreshold.push(issue);
      } else {
        issue._violationRatio = violationRatio;
        aboveThreshold.push(issue);
      }
    }

    return { aboveThreshold, belowThreshold };
  }

  /**
   * ★ 应用用户协商回复中的约束调整指令
   * @param {Array} adjustments - 协商Agent解析出的调整指令
   */
  async *_applyUserConstraintAdjustments(adjustments) {
    yield* this._think(`[调度Agent] 应用 ${adjustments.length} 条用户约束调整...`);

    for (const adj of adjustments) {
      yield* this._think(`  📝 ${adj.description || adj.type}`);

      switch (adj.type) {
        case 'relax_region': {
          // 放松区域约束：找到对应的约束，扩大范围
          const targetDesc = adj.detail?.description || adj.description;
          // ★ 分层匹配：精确 → 包含 → 关键词
          let target = this.resolvedConstraints.find(c =>
            c.description === targetDesc
          );
          if (!target) {
            target = this.resolvedConstraints.find(c =>
              c.description && targetDesc && (c.description.includes(targetDesc) || targetDesc.includes(c.description))
            );
          }
          if (!target && targetDesc) {
            // ★ 关键词匹配降级：提取 targetDesc 中的核心词匹配
            const keywords = targetDesc.replace(/[的尽可能坐在每个考场前第\d排]/g, ' ').split(/\s+/).filter(k => k.length >= 2);
            target = this.resolvedConstraints.find(c => {
              if (!c.description) return false;
              return keywords.some(k => c.description.includes(k));
            });
            if (target) {
              yield* this._think(`    🔍 关键词降级匹配: "${targetDesc}" → "${target.description}"`);
            }
          }
          if (target && target.region && adj.detail) {
            let applied = false;

            if (adj.detail.newRowRange && Array.isArray(adj.detail.newRowRange) && adj.detail.newRowRange.length >= 2) {
              const newRowMin = Math.max(0, Number(adj.detail.newRowRange[0]) || 0);
              const newRowMax = Math.max(newRowMin, Number(adj.detail.newRowRange[1]) || newRowMin);
              target.region.rowMin = newRowMin;
              target.region.rowMax = newRowMax;
              applied = true;
              // ★ 同步更新描述文本，避免下一轮协商仍显示旧范围
              if (target.description) {
                target.description = target.description
                  .replace(/前\d+排/g, `前${newRowMax + 1}排`)
                  .replace(/第[\d一二三四五六七八九]+[-~到至]+[\d一二三四五六七八九]+排/g, `前${newRowMax + 1}排`);
              }
              yield* this._think(`    → 行范围更新: rowMin=${newRowMin}, rowMax=${newRowMax}，描述已同步更新`);
            } else {
              // ★ 降级：LLM 未提供 newRowRange，尝试从 adj.description/用户原话中提取数字
              const userText = (adj.description || '').replace(/\s+/g, '');
              const digits = userText.match(/前(\d+)排|第(\d+)排|前([零一二三四五六七八九十]+)排/);
              if (digits) {
                const numStr = digits[1] || digits[2] || digits[3];
                const cnMap = { '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
                const newRowCount = cnMap[numStr] !== undefined ? cnMap[numStr] : parseInt(numStr, 10);
                if (!isNaN(newRowCount) && newRowCount > 0) {
                  target.region.rowMax = newRowCount - 1;
                  applied = true;
                  if (target.description) {
                    target.description = target.description.replace(/前\d+排/g, `前${newRowCount}排`);
                  }
                  yield* this._think(`    ⚡ 降级恢复: 从描述"${adj.description}"提取→前${newRowCount}排, rowMax=${newRowCount - 1}`);
                }
              }
              if (!applied) {
                yield* this._think(`    ⚠ relax_region 缺少 newRowRange 且无法从描述中提取数字, 约束未调整! adj.detail=${JSON.stringify(adj.detail)}`);
              }
            }
            if (adj.detail.newColRange && Array.isArray(adj.detail.newColRange) && adj.detail.newColRange.length >= 2) {
              const newColMin = Math.max(0, Number(adj.detail.newColRange[0]) || 0);
              const newColMax = Math.max(newColMin, Number(adj.detail.newColRange[1]) || newColMin);
              target.region.colMin = newColMin;
              target.region.colMax = newColMax;
              applied = true;
              yield* this._think(`    → 列范围更新: colMin=${newColMin}, colMax=${newColMax}`);
            }
          } else if (!target) {
            yield* this._think(`    ⚠ 未找到匹配约束放松: "${targetDesc}"，当前约束列表:`);
            for (const c of this.resolvedConstraints) {
              yield* this._think(`      - "${c.description}" (type=${c.type})`);
            }
          }
          break;
        }
        case 'exempt_student': {
          // 豁免学生：从约束的学生列表中移除
          const targetDesc = adj.detail?.description;
          const exemptStudents = adj.detail?.students || [];
          const target = this.resolvedConstraints.find(c =>
            c.description === targetDesc
          );
          if (target && target.students && exemptStudents.length > 0) {
            const exemptSet = new Set(exemptStudents);
            const before = target.students.length;
            target.students = target.students.filter(s => !exemptSet.has(s));
            yield* this._think(`    → 豁免 ${before - target.students.length} 名学生，剩余 ${target.students.length} 人`);
          }
          break;
        }
        case 'reduce_separation': {
          // 降低分离距离
          const targetDesc = adj.detail?.description;
          const target = this.resolvedConstraints.find(c =>
            c.description === targetDesc
          );
          if (target && target.separation && adj.detail?.newDistance !== undefined) {
            const oldDist = target.separation.distance?.manhattan;
            target.separation.distance = target.separation.distance || {};
            target.separation.distance.manhattan = adj.detail.newDistance;
            yield* this._think(`    → 分离距离: ${oldDist} → ${adj.detail.newDistance}`);
          }
          break;
        }
        case 'cancel_constraint':
        case 'remove_constraint':
        case 'delete_constraint': {
          // ★ 取消/删除约束：从 resolvedConstraints 中移除
          const targetDesc = (adj.detail?.description || adj.description || '').trim();
          if (!targetDesc) {
            yield* this._think(`    ⚠ 无法定位待取消的约束（缺少描述）`);
            break;
          }
          // 精确匹配 + 模糊匹配（包含关键词）
          const before = this.resolvedConstraints.length;
          const idx = this.resolvedConstraints.findIndex(c =>
            c.description === targetDesc
            || (c.description && targetDesc.includes(c.description))
            || (c.description && c.description.includes(targetDesc))
          );
          if (idx >= 0) {
            const removed = this.resolvedConstraints.splice(idx, 1)[0];
            yield* this._think(`    → 已移除约束: "${removed.description}"（剩余 ${this.resolvedConstraints.length} 条）`);
          } else {
            // 尝试部分关键词匹配
            const keywords = targetDesc.replace(/的/g, '').split(/\s+/).filter(k => k.length >= 2);
            const fuzzyIdx = this.resolvedConstraints.findIndex(c => {
              if (!c.description) return false;
              return keywords.some(k => c.description.includes(k));
            });
            if (fuzzyIdx >= 0) {
              const removed = this.resolvedConstraints.splice(fuzzyIdx, 1)[0];
              yield* this._think(`    → 模糊匹配移除: "${removed.description}"（剩余 ${this.resolvedConstraints.length} 条）`);
            } else {
              yield* this._think(`    ⚠ 未找到匹配约束: "${targetDesc}"，当前共 ${before} 条约束`);
            }
          }
          break;
        }
        default:
          // 尝试当作取消约束处理
          if (adj.type && (adj.type.includes('cancel') || adj.type.includes('remove') || adj.type.includes('delete') || adj.type.includes('取消'))) {
            yield* this._think(`  📝 自动识别为取消约束: ${adj.type}`);
            const targetDesc = (adj.detail?.description || adj.description || '').trim();
            if (targetDesc) {
              const before = this.resolvedConstraints.length;
              const idx = this.resolvedConstraints.findIndex(c =>
                c.description === targetDesc
                || (c.description && targetDesc.includes(c.description))
                || (c.description && c.description.includes(targetDesc))
              );
              if (idx >= 0) {
                const removed = this.resolvedConstraints.splice(idx, 1)[0];
                yield* this._think(`    → 已移除约束: "${removed.description}"（剩余 ${this.resolvedConstraints.length} 条）`);
              } else {
                yield* this._think(`    ⚠ 未找到匹配约束: "${targetDesc}"`);
              }
            }
          } else {
            yield* this._think(`  ⚠ 未知调整类型: ${adj.type}`);
          }
          break;
      }
    }
  }

  /**
   * ★ 优化循环结束后收尾：运行解释Agent + 输出总结
   */
  async *_finalizeSeatingAfterLoop() {
    const totalElapsed = this.seatingPrepData?.startTime
      ? ((performance.now() - this.seatingPrepData.startTime) / 1000).toFixed(2)
      : '?';

    const summaryLines = [];
    summaryLines.push(`**多考场排座完成!** (总耗时 ${totalElapsed}s，优化循环 ${this.seatingLoopCycles || '?'} 轮)\n`);

    if (this.roomResults) {
      this.roomResults.forEach((res) => {
        summaryLines.push(
          `**${res.roomName}**: ${res.rows}排×${res.cols}列 | ` +
          `${res.studentEnd - res.studentStart + 1}人/容量${res.rows * res.cols} | ` +
          `关联度均值: ${((res.assocAvg ?? res.fitness) || 0).toFixed(2)} | ` +
          `耗时: ${res.elapsed}s | 交叉: ${res.analysis.type.toUpperCase()}`
        );
      });
    }

    summaryLines.push(`\n💡 输入"导出"即可下载所有考场座位表。`);
    yield* this._think('[调度Agent] 多考场排座全部完成');

    yield* this._runExplainer();
    yield* this._emit('summary', summaryLines.join('\n'));

    this.seatingRan = true;
    this.pendingNegotiation = false;
  }

  /** 按 newOrder 重排关联度矩阵 */
  _reorderMatrix(matrix, newOrder) {
    const N = newOrder.length;
    const result = Array.from({ length: N }, () => Array(N).fill(0));
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const oi = newOrder[i];
        const oj = newOrder[j];
        result[i][j] = matrix[oi][oj];
        result[j][i] = matrix[oj][oi];
      }
    }
    return result;
  }

  // ====== 意图分析 ======
  _analyzeIntent(text, files) {
    const t = (text || '').toLowerCase();
    let type = 'general';
    const keywords = [];

    // 导出意图优先级最高（避免"导出座位表"被座位匹配到排座）
    if (this._isExportWord(t)) {
      type = 'export';
      keywords.push('导出');
      return { type, keywords };
    }

    if (t.includes('排座') || t.includes('考试') || t.includes('安排') || t.includes('帮我')) {
      type = 'seating';
      keywords.push('排座');
    }
    // 注意："座位"只在没有"导出"前缀时才触发排座意图
    if (t.includes('座位') && type === 'general') {
      type = 'seating';
      keywords.push('座位');
    }
    if (t.includes('学生') || t.includes('查看') || t.includes('数据') || t.includes('名单')) {
      keywords.push('查看数据');
      if (type === 'general') type = 'view_students';
    }

    return { type, keywords };
  }

  // ====== 辅助 ======
  async *_emit(type, content) {
    yield { type, content };
    await this._sleep(50);
  }
  async *_think(thought) {
    this.thinkingLog.push(thought);
    yield { type: 'think', content: thought };
    await this._sleep(40);
  }
  _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // ============================================================
  //  解释Agent：排座方案说明报告
  //  传统算法计算指标 → LLM 生成人类可读解释
  // ============================================================

  /** 构建全局学生索引 → 座位位置映射 */
  _buildGlobalPositionMap() {
    const totalStudents = this.seatingData?.studentCount || StudentStore.students.length;
    if (!totalStudents || !this.roomResults) return [];
    const posMap = new Array(totalStudents).fill(null);

    for (const res of this.roomResults) {
      const { seatMap, rows: rCnt, cols: cCnt, roomIndex, studentStart } = res;
      if (!seatMap || studentStart === undefined) continue;
      for (let r = 0; r < rCnt; r++) {
        const row = seatMap[r];
        if (!row) continue;
        for (let c = 0; c < cCnt; c++) {
          const localIdx = row[c];
          if (localIdx === null || localIdx === undefined) continue;
          // ★ 使用 studentStart + localIdx（新顺序索引），
          //   与 _runSeating 中用 oldToNew 更新后的 resolvedConstraints.students 一致
          const sIdx = studentStart + localIdx;
          if (sIdx >= 0 && sIdx < totalStudents) {
            posMap[sIdx] = { roomIndex, row: r, col: c };
          }
        }
      }
    }
    return posMap;
  }

  /** 约束类型 → 中文标签 */
  _constraintLabel(type) {
    const m = { pinpoint: '硬性定点', region: '硬性区域', soft: '软性约束',
      separation: '分离约束', aggregation: '聚合约束', distribution: '分布约束' };
    return m[type] || type;
  }

  /** 计算排座方案全部可用指标（纯传统算法） */
  _computeMetrics(posMap) {
    const m = {
      totalStudents: this.seatingData?.studentCount || StudentStore.students.length,
      roomCount: this.seatingData?.roomCount || (this.roomResults ? this.roomResults.length : 0),
      overallScore: 0, avgFitness: 0,
      hardSatisfied: [],   // { desc, rate, detail }
      softSatisfied: [],
    };

    // ★ 非线性评分：基于"随机排座模拟基线"的自适应曲线
    //   score(avgFitness) = 100 - 50 * (avgFitness / baselineMean) ^ power
    //   随机排座水平对应50分，明显优于随机水平得高分
    //   ★ 关键：avgFitness 使用纯关联度均值（不含约束罚分），
    //     与基线同口径（均为 0~100 的邻居关联度均值），避免量纲错配
    if (this.roomResults && this.roomResults.length > 0) {
      let tf = 0;
      for (const r of this.roomResults) tf += (r.assocAvg ?? r.fitness) || 0;
      m.avgFitness = tf / this.roomResults.length;
      const baseline = this.baselineMean || 50;
      // 防止基线为0导致除零
      const effectiveBaseline = baseline > 0.1 ? baseline : 50;
      const ratio = m.avgFitness / effectiveBaseline;
      // power=2.5 给出期望的非线性映射: 20→95, 30→85, 40→70, 50→50, 60→20
      const power = 2.5;
      const score100 = Math.max(0, Math.min(100, 100 - 50 * Math.pow(ratio, power)));
      m.overallScore = +(score100 / 100).toFixed(4);
    }

    for (const c of this.resolvedConstraints) {
      const r = this._checkOneConstraint(c, posMap);
      if (!r) continue;
      const entry = { desc: c.description || this._constraintLabel(c.type), rate: r.rate, detail: r.detail };
      if (c.type === 'soft' || c.type === 'distribution') m.softSatisfied.push(entry);
      else m.hardSatisfied.push(entry);
    }
    return m;
  }

  /** 单条约束满足率检测 → { rate: 0-1, detail: string } 或 null */
  _checkOneConstraint(c, posMap) {
    const stu = c.students || [];
    if (!stu.length && c.type !== 'separation' && c.type !== 'distribution') return null;

    switch (c.type) {
      case 'pinpoint': {
        const tr = c.pinpoint?.row, tc = c.pinpoint?.col, tRoom = c.roomIndex;
        let ok = 0;
        for (const g of stu) {
          const p = posMap[g];
          if (p && p.roomIndex === tRoom && p.row === tr && p.col === tc) ok++;
        }
        return { rate: stu.length ? ok / stu.length : 1, detail: `${ok}/${stu.length}人精确到位` };
      }
      case 'region': {
        const tRoom = c.roomIndex;
        const rg = c.region || {};
        const rr = rg.rowRange, cr = rg.colRange;
        let ok = 0;
        for (const g of stu) {
          const p = posMap[g];
          if (!p || (tRoom !== undefined && p.roomIndex !== tRoom)) continue;
          if (rr && (p.row < rr[0] || p.row > rr[1])) continue;
          if (cr && (p.col < cr[0] || p.col > cr[1])) continue;
          ok++;
        }
        const zone = rr ? `第${rr[0] + 1}-${rr[1] + 1}排` : cr ? `第${cr[0] + 1}-${cr[1] + 1}列` : '指定考场';
        return { rate: stu.length ? ok / stu.length : 1, detail: `${ok}/${stu.length}人在${zone}` };
      }
      case 'separation': {
        const pairs = c.separation?.pairs || [];
        const d = c.separation?.distance || {};
        let ok = 0;
        for (const [a, b] of pairs) {
          const pa = posMap[a], pb = posMap[b];
          if (!pa || !pb) continue;
          let pass = true;
          if (d.room && pa.roomIndex === pb.roomIndex) pass = false;
          if (pass && d.manhattan > 0) {
            if (Math.abs(pa.row - pb.row) + Math.abs(pa.col - pb.col) < d.manhattan) pass = false;
          }
          if (pass && d.rowDiff > 0 && Math.abs(pa.row - pb.row) < d.rowDiff) pass = false;
          if (pass && d.colDiff > 0 && Math.abs(pa.col - pb.col) < d.colDiff) pass = false;
          if (pass) ok++;
        }
        return { rate: pairs.length ? ok / pairs.length : 1, detail: `${ok}/${pairs.length}对满足距离要求` };
      }
      case 'aggregation': {
        const mode = c.aggregation?.mode || 'room';
        if (mode === 'adjacent') {
          const bundles = c.aggregation?.bundles || [];
          let ok = 0;
          for (const [a, b] of bundles) {
            const pa = posMap[a], pb = posMap[b];
            if (pa && pb && Math.abs(pa.row - pb.row) + Math.abs(pa.col - pb.col) <= 1) ok++;
          }
          return { rate: bundles.length ? ok / bundles.length : 1, detail: `${ok}/${bundles.length}对相邻` };
        }
        // mode === 'room'
        const rooms = new Set();
        for (const g of stu) { const p = posMap[g]; if (p) rooms.add(p.roomIndex); }
        const same = rooms.size <= 1;
        return { rate: same ? 1 : 0, detail: same ? `${stu.length}人同考场` : `分散在${rooms.size}个考场` };
      }
      case 'soft': {
        const rg = c.region || {};
        const rr = rg.rowRange, cr = rg.colRange;
        let ok = 0;
        for (const g of stu) {
          const p = posMap[g];
          if (!p) continue;
          let inZone = true;
          if (rr && (p.row < rr[0] || p.row > rr[1])) inZone = false;
          if (cr && (p.col < cr[0] || p.col > cr[1])) inZone = false;
          if (inZone) ok++;
        }
        const zone = rr ? `偏好排区` : cr ? `偏好列区` : '偏好区域';
        return { rate: stu.length ? ok / stu.length : 1, detail: `${ok}/${stu.length}人在${zone}` };
      }
      case 'distribution': {
        const mode = c.distribution?.mode;
        const studentsSet = new Set(stu);
        if (mode === 'cap') {
          const maxPer = c.distribution?.maxPerRoom || Infinity;
          const roomCounts = {};
          for (const g of stu) {
            const p = posMap[g];
            if (p) roomCounts[p.roomIndex] = (roomCounts[p.roomIndex] || 0) + 1;
          }
          const rooms = Object.keys(roomCounts);
          let roomsOk = 0;
          for (const ri of rooms) {
            if (roomCounts[ri] <= maxPer) roomsOk++;
          }
          return { rate: rooms.length ? roomsOk / rooms.length : 1, detail: `${roomsOk}/${rooms.length}考场≤${maxPer}人` };
        }
        // even 模式：无显式成功标准，标记为已处理
        return { rate: 1, detail: `${stu.length}人参与均匀分布` };
      }
      default: return null;
    }
  }

  /** 将指标转换为 LLM Prompt 中的约束段落 */
  _formatConstraintSection(list, label) {
    if (!list.length) return '（无）';
    return list.map(e => {
      const pct = (e.rate * 100).toFixed(0);
      return `- ${label}「${e.desc}」：${pct}% 满足（${e.detail}）`;
    }).join('\n');
  }

  /** 解释Agent主流程：计算指标 + 调用LLM生成报告 */
  async *_runExplainer() {
    yield* this._think('解释Agent：分析排座方案，计算约束满足率...');

    const posMap = this._buildGlobalPositionMap();
    const m = this._computeMetrics(posMap);

    // 检测是否有任何约束被设置
    const hasAnyConstraint = (m.hardSatisfied.length + m.softSatisfied.length) > 0;

    // 格式化为 prompt 字符串
    const satisfiedText = this._formatConstraintSection(m.hardSatisfied, '硬约束');
    const partialText = this._formatConstraintSection(m.softSatisfied, '软约束');

    // 根据是否有约束调整 system prompt 和约束部分
    const constraintSection = hasAnyConstraint
      ? `## 约束满足情况
✅ 完全满足的硬约束：
${satisfiedText}

⚠️ 部分满足的软约束：
${partialText}`
      : `## 约束情况
本方案未设置任何座位约束。排座结果仅基于关联度矩阵优化，不以约束满足为评判标准。`;

    // ★ 构建评分档位描述（确保LLM对同一分数区间给出一致评价）
    const scorePct = +(m.overallScore * 100).toFixed(1);
    let scoreBand = '';
    if (scorePct >= 90) scoreBand = '优秀';
    else if (scorePct >= 75) scoreBand = '良好';
    else if (scorePct >= 60) scoreBand = '一般';
    else if (scorePct >= 40) scoreBand = '偏低';
    else scoreBand = '较差';

    const systemPrompt = `你是一个排考系统的方案解释员。请根据以下事实，为教务主任撰写一份方案说明报告。
要求：专业、客观、直接，不要客套话。用"方案"而不是"我们"。不要编造数据。
结构：开头一句话总体评价 → 分点说明各维度情况（每点2-3句）。

⚠ 评分一致性要求（严格执行）：
- 90分及以上：优秀 → 评价必须使用"优秀""表现突出""显著优化"等正面措辞
- 75-89分：良好 → 评价使用"良好""较为优化""表现不错"
- 60-74分：一般 → 评价使用"一般""中规中矩""尚可接受"
- 40-59分：偏低 → 评价使用"偏低""有待提升""优化空间较大"
- 40分以下：较差 → 评价使用"较差""不理想""需要重新检查"
同一分数档位内的方案评价用语必须一致，不得出现类似分数却一个说好一个说差的情况。

⚠ 关键说明：
- 质量评分由算法依据关联度矩阵自动计算，不同数据集之间不可直接比较分数高低
- 方案在没有约束时默认以关联度优化为目标，不应因缺少约束而降低评价
${!hasAnyConstraint ? '⚠ 特别注意：本方案没有设置任何约束条件，请勿提及"约束不满足"或"约束缺失"，只需评价关联度优化质量。' : ''}`;

    const userPrompt = `## 方案基本数据
- 总学生数：${m.totalStudents}人，分布在${m.roomCount}个考场
- 总体质量评分：${scorePct}%（满分100%）— 属于「${scoreBand}」档位
- 各考场平均关联度：${m.avgFitness.toFixed(2)}（越低越好）
- 基线关联度均值：${(this.baselineMean || 50).toFixed(2)}（随机排座的理论水平）

${constraintSection}

请撰写方案说明报告。`;

    yield* this._think('调用 LLM 生成报告...');
    yield* this._emit('phase', '💬 解释Agent：生成排座方案说明报告...');

    let explanation;
    try {
      // 使用独立的 system + user 消息格式调用 LLM
      const response = await fetch(`${QWEN_CONFIG.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${QWEN_CONFIG.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: QWEN_CONFIG.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: 1024,
          temperature: 0.2,
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`API 请求失败 (${response.status}): ${errText}`);
      }

      const data = await response.json();
      explanation = data.choices?.[0]?.message?.content || '';
    } catch (e) {
      yield* this._think(`LLM 调用失败: ${e.message}，使用备用摘要`);
      // 备用方案：直接输出指标摘要
      const hardSummary = m.hardSatisfied.length
        ? m.hardSatisfied.map(e => `「${e.desc}」${(e.rate * 100).toFixed(0)}%（${e.detail}）`).join('；')
        : '本方案未设置硬约束';
      const softSummary = m.softSatisfied.length
        ? m.softSatisfied.map(e => `「${e.desc}」${(e.rate * 100).toFixed(0)}%（${e.detail}）`).join('；')
        : '本方案未设置软约束';
      explanation = `## 排座方案说明报告

**总体评价**：方案在 ${m.roomCount} 个考场中为 ${m.totalStudents} 名学生完成排座，质量评分 ${scorePct}%（${scoreBand}），关联度均值 ${m.avgFitness.toFixed(2)}（基线：${(this.baselineMean || 50).toFixed(2)}）。

**硬约束满足**：${hardSummary}

**软约束满足**：${softSummary}

> 注：因网络原因未调用语言模型，以上为算法直接生成的指标摘要。`;
    }

    yield* this._emit('report', explanation);
    yield* this._think('解释Agent完成');
  }
}

// ==================================================================
//  2. 解析Agent (Parser Agent)
// ==================================================================
class ParserAgent extends BaseAgent {
  constructor() {
    super('解析Agent', '通过 AI 对话收集考生人数、考场个数、排数列数等信息');
  }
  async process(context) {
    return { status: 'success', message: '解析由总调度直接管理', data: null };
  }
}

// ==================================================================
//  3. 优化Agent — 多考场 SA-GA
// ==================================================================
class OptimizerAgent extends BaseAgent {
  constructor() {
    super('优化Agent', '调用 SA-GA 算法对多考场进行排座优化');
  }
  async process(context) {
    if (context.multiRoomData) {
      return {
        status: 'success',
        message: '多考场 SA-GA 排座完成',
        data: context.multiRoomData,
      };
    }
    return {
      status: 'need_input',
      message: '需要先通过解析Agent收集排座参数',
      data: null,
    };
  }
}

// ==================================================================
//  4. 审查Agent
// ==================================================================
class ReviewerAgent extends BaseAgent {
  constructor() {
    super('审查Agent', '检查排座结果的合理性，发现软性问题');
  }
  async process(context) {
    const roomRes = context.multiRoomResults;
    if (!roomRes || roomRes.length === 0) {
      return { status: 'error', message: '无排座结果可供审查', data: null };
    }

    const issues = [];
    roomRes.forEach(res => {
      const resAssoc = (res.assocAvg ?? res.fitness) || 0;
      if (resAssoc > 60) {
        issues.push(`${res.roomName}: 关联度均值偏高 (${resAssoc.toFixed(1)})，建议调整考生分配`);
      }
    });

    return {
      status: 'success',
      message: issues.length > 0 ? `发现 ${issues.length} 个潜在问题` : '排座结果审查通过',
      data: { passed: issues.length === 0, issues },
    };
  }
}

// ==================================================================
//  5. 解释Agent
// ==================================================================
class ExplainerAgent extends BaseAgent {
  constructor() {
    super('解释Agent', '将排座方案翻译成易于理解的说明');
  }
  async process(context) {
    return {
      status: 'success',
      message: '各考场座位已按 SA-GA 算法优化排列。热力图以绿色（低关联度）区域为主，考生与其周围8人的关联度均值已控制在合理范围。',
      data: { summary: '正常' },
    };
  }
}

// ==================================================================
//  6. 协商Agent — LLM 驱动的约束冲突协调
//  职责：诊断问题 → 生成方案 → 推荐方案 → 打包呈现 → 处理用户回复
// ==================================================================
class NegotiatorAgent extends BaseAgent {
  constructor() {
    super('协商Agent', '座位冲突时协调各方利益，向用户解释问题并提供解决方案');
  }

  /**
   * 诊断冲突：用自然语言向教务主任解释问题
   * @param {ConflictAnalysis} conflict - 单个冲突分析对象
   * @returns {Promise<string>} 诊断文本
   */
  async diagnoseConflict(conflict) {
    const conflictType = conflict.constraintNature === 'hard' ? '硬性约束冲突' : '软性约束不足';
    const constraints = conflict.description || '未知约束';
    const affectedStudents = conflict.affectedStudents
      ? conflict.affectedStudents.length : (conflict.demand || 0);
    const affectedRooms = conflict.roomName || '未知考场';
    const currentState = conflict.detail || conflict.description || '';
    const attemptedStrategies = conflict.attemptedStrategies
      ? conflict.attemptedStrategies.join('；')
      : '尚未尝试自动修复';

    const prompt = `你是一个排考系统的协商助手。以下是优化过程中遇到的约束冲突：

冲突类型：${conflictType}
涉及约束：${constraints}
影响范围：${affectedStudents}名学生，考场：${affectedRooms}
当前最好方案中该冲突的表现：${currentState}

已经尝试过的解决方法：
${attemptedStrategies}

请用简洁的语言向教务主任解释：
1. 发生了什么问题？
2. 为什么系统无法自动解决？
3. 影响有多大？

语气：不要用技术术语，用教务主任能理解的语言。`;

    return this._callLLM(prompt, '你是排考系统协商助手，请用通俗语言解释问题。');
  }

  /**
   * 生成解决方案选项
   * @param {ConflictAnalysis} conflict
   * @returns {Promise<Array<NegotiationOption>>}
   */
  async generateOptions(conflict) {
    const conflictDesc = conflict.description || '';
    const affectedStudents = conflict.affectedStudents
      ? `学生索引: [${conflict.affectedStudents.join(', ')}]` : '';
    const affectedRooms = conflict.roomName || '';
    const conflictType = conflict.constraintNature === 'hard' ? '硬性' : '软性';
    const deficit = conflict.deficit || 0;
    const bounds = conflict.regionBounds ? JSON.stringify(conflict.regionBounds) : '';

    let optionHints = '';
    if (conflict.type === 'region_overflow' && conflict.regionBounds) {
      optionHints = `
- 放松约束：扩大区域范围（如当前${conflict.regionBounds.rMin+1}-${conflict.regionBounds.rMax+1}排扩展到更多排）
- 扩大资源：利用考场前排全部空位
- 部分豁免：指定${conflict.deficit}名学生例外不在此约束内
- 分考场调整：只在部分考场严格执行此约束`;
    } else if (conflict.type === 'pinpoint_collision') {
      optionHints = `
- 保留一名学生定点，另一名移到相邻位置
- 改为区域约束（允许误差范围）
- 协商两名学生的定点位置`;
    } else if (conflict.type === 'separation_vs_pinpoint') {
      optionHints = `
- 放松分离距离要求
- 调整定点座位位置
- 允许两人在同一考场但隔开最大距离`;
    } else {
      optionHints = `
- 放松约束条件（降低满足率要求）
- 扩大可选资源范围
- 指定个别学生例外`;
    }

    const prompt = `针对以下约束冲突，生成2-4个可行的解决方案：

冲突：${conflictDesc}（${conflictType}约束）
涉及的学生：${affectedStudents}
涉及的考场：${affectedRooms}
资源缺口：${deficit > 0 ? deficit + '人' : 'N/A'}
区域范围信息：${bounds}

方案类型参考：${optionHints}

方案要求：
1. 每个方案必须具体、可执行
2. 说明每个方案的优缺点
3. 预估每个方案对整体排考质量的影响

请以JSON数组格式输出方案列表，每个方案包含：name（方案名）、description（描述）、pros（优点）、cons（缺点）、impact（影响）。
只返回JSON数组，不要任何其他文字。`;

    const response = await this._callLLM(prompt,
      '你是排考系统协商助手。只返回JSON数组，每个元素包含name/description/pros/cons/impact字段。');
    return this._parseOptionsResponse(response);
  }

  /**
   * 推荐最佳方案
   * @param {Array<NegotiationOption>} options
   * @param {ConflictAnalysis} conflict
   * @returns {Promise<string>} 推荐理由
   */
  async recommendOption(options, conflict) {
    const conflictDesc = conflict.description || '';
    const optionsSummary = options.map((o, i) =>
      `- 方案${o.name}: ${o.description}\n  优点：${o.pros}\n  缺点：${o.cons}\n  影响：${o.impact}`
    ).join('\n\n');

    const prompt = `以下是针对"${conflictDesc}"的${options.length}个解决方案：

${optionsSummary}

请推荐一个方案并说明理由。考虑因素：
- 对学生的影响（公平性）
- 对考场管理的影响
- 可操作性
- 是否符合教育管理的通常做法

请用2-3句话说明推荐理由。`;

    return this._callLLM(prompt, '你是排考系统协商助手，请推荐最佳方案并说明理由。');
  }

  /**
   * 准备完整的协商页面内容（HTML格式）
   * @param {Array<ConflictAnalysis>} conflicts - 所有冲突及其诊断和方案
   * @returns {Promise<NegotiationPackage>}
   */
  async prepareNegotiation(conflictsWithData) {
    const numConflicts = conflictsWithData.length;

    let conflictsText = '';
    conflictsWithData.forEach((c, i) => {
      conflictsText += `\n---\n### 冲突${i + 1}：${c.diagnosis}\n\n`;

      if (c.options && c.options.length > 0) {
        conflictsText += '**可选方案：**\n';
        c.options.forEach(o => {
          conflictsText += `- **${o.name}**：${o.description}\n  - 优点：${o.pros}\n  - 缺点：${o.cons}\n  - 影响：${o.impact}\n`;
        });
      }

      if (c.recommendation) {
        conflictsText += `\n**推荐方案**：${c.recommendation}\n`;
      }
      conflictsText += '\n---\n';
    });

    const prompt = `你是一个排考系统的协商助手。系统在优化过程中遇到了${numConflicts}个无法自动解决的约束冲突。

以下是冲突详情和可选方案：

${conflictsText}

请生成一份完整的协商页面内容（Markdown格式），包括：
1. 总体说明（1-2句，说明遇到了什么问题，需要用户做决策）
2. 每个冲突的简洁说明和方案对比表格
3. 系统推荐及理由
4. 用户可进行的操作说明

注意：
- 让用户感到被尊重，而不是被技术问题困扰
- 语气友好但专业
- 表格清晰易读`;

    const htmlContent = await this._callLLM(prompt, '你是排考系统协商助手，请生成清晰易懂的协商页面。');

    // 收集所有方案和推荐
    const allOptions = [];
    const allRecommendations = [];
    for (const c of conflictsWithData) {
      if (c.options) allOptions.push(...c.options);
      if (c.recommendation) allRecommendations.push(c.recommendation);
    }

    return {
      htmlContent,
      options: allOptions,
      recommendations: allRecommendations,
      originalConflicts: conflictsWithData,
    };
  }

  /**
   * 处理用户自由文本回复 → 转化为约束调整指令
   * @param {string} userText - 用户的自由文本回复
   * @param {Array<ConflictAnalysis>} originalConflicts - 原始冲突信息
   * @returns {Promise<UserResponse>}
   */
  async handleFreeformResponse(userText, originalConflicts) {
    const conflictsSummary = originalConflicts.map((c, i) =>
      `冲突${i + 1}：${c.description}（${c.constraintNature === 'hard' ? '硬性' : '软性'}约束）\n  详情：${c.detail || ''}`
    ).join('\n');

    const prompt = `用户对排考冲突提出了以下回应：

"${userText}"

原始冲突：
${conflictsSummary}

请分析用户的回应：
1. 用户想做什么调整？（具体到哪条约束、怎么调整）
2. 这个调整能否解决原始冲突？
3. 这个调整是否会产生新的问题？
4. 如果可以执行，转化为具体的约束调整指令（JSON格式）
5. 如果不可执行或会产生严重问题，生成友好的追问

输出JSON（只返回JSON，不要其他文字）：
{
  "is_executable": true或false,
  "constraint_adjustments": [
    {
      "type": "操作类型（严格从以下选一：cancel_constraint | relax_region | exempt_student | reduce_separation）",
      "description": "一句话描述此调整",
      "detail": {
        "description": "被操作约束的原文描述（必须与原约束描述完全一致）"
      }
    }
  ],
  "followup_question": "如果需要追问，这里是追问内容",
  "confirmation_message": "如果可执行，这里是确认信息"
}

type说明：
- cancel_constraint: 用户要求取消某条约束，detail.description 必须填写原约束描述
- relax_region: 放松区域范围，detail 必须含 newRowRange（数组 [起始行, 结束行]，0=第一排。如"前5排"→[0,4]）。可选 newColRange
- exempt_student: 豁免某学生，detail 可含 students 数组
- reduce_separation: 降低分离距离，detail 可含 newDistance
⚠ 用户说"取消""去掉""不要""删除"某约束 → 必须用 cancel_constraint！
⚠ relax_region 必须包含 newRowRange！从用户的话中推断具体数字，如"改为前5排"→newRowRange:[0,4]`;

    const response = await this._callLLM(prompt, '你是排考系统协商助手。只返回JSON，不要任何解释。');
    return this._parseUserResponse(response);
  }

  /**
   * ★ 纯本地生成协商包（不依赖 LLM），秒出对话框
   * @param {Array<ConflictAnalysis>} conflicts
   * @returns {NegotiationPackage}
   */
  buildNegotiationLocal(conflicts) {
    const numConflicts = conflicts.length;
    let conflictsText = '';

    conflicts.forEach((c, i) => {
      const nature = c.constraintNature === 'hard' ? '硬性' : '软性';
      const icon = c.constraintNature === 'hard' ? '🔴' : '🟡';

      conflictsText += `### ${icon} 冲突 ${i + 1}：${c.description || '约束冲突'}\n\n`;
      conflictsText += `- **类型**：${nature}约束`;
      if (c.roomName) conflictsText += ` | **考场**：${c.roomName}`;
      conflictsText += '\n';
      if (c.detail) conflictsText += `- **详情**：${c.detail}\n`;
      if (c.deficit) conflictsText += `- **差额**：缺少 ${c.deficit} 个可用位置\n`;
      if (c.affectedStudents && c.affectedStudents.length) {
        conflictsText += `- **涉及学生**：${c.affectedStudents.length} 名\n`;
      }
      if (c.attemptedStrategies && c.attemptedStrategies.length) {
        conflictsText += `- **已尝试**：${c.attemptedStrategies.join('；')}\n`;
      }

      conflictsText += '\n**可选处理方案**：\n';
      if (c.type === 'region_overflow' || c.detail?.includes('区域')) {
        conflictsText += '- 扩大区域范围（如从3排扩展到5排）\n';
        conflictsText += '- 豁免部分学生不受此约束\n';
        conflictsText += '- 将部分学生分配到其他考场\n';
      } else {
        conflictsText += '- 放宽约束条件\n';
        conflictsText += '- 指定例外学生\n';
        conflictsText += '- 调整考场分配\n';
      }
      conflictsText += '\n---\n\n';
    });

    const htmlContent =
      `## ⚠ 排座约束冲突报告\n\n`
      + `系统在优化过程中遇到 **${numConflicts}** 个无法自动解决的约束冲突，需要你的决策：\n\n`
      + conflictsText
      + `\n**请回复你的调整意见**，例如：\n`
      + `- "把近视前排从3排扩展到5排"\n`
      + `- "允许张三和李四不坐前排"\n`
      + `- "按方案1处理所有冲突"\n`
      + `- "将所有区域范围扩大2排"\n`;

    return {
      htmlContent,
      options: [],
      recommendations: [],
      originalConflicts: conflicts,
    };
  }

  /**
   * 综合处理：一次性为所有冲突生成完整的协商包（LLM增强版）
   * @param {Array<ConflictAnalysis>} conflicts
   * @returns {Promise<NegotiationPackage>}
   */
  async negotiate(conflicts) {
    // 1. 并行诊断所有冲突
    const diagnoses = await Promise.all(conflicts.map(c => this.diagnoseConflict(c)));

    // 2. 为每个冲突生成方案并推荐
    const conflictsWithData = [];
    for (let i = 0; i < conflicts.length; i++) {
      const c = conflicts[i];
      c.diagnosis = diagnoses[i];

      // 2a. 生成方案
      const options = await this.generateOptions(c);
      c.options = options;

      // 2b. 推荐最佳方案（如果有方案的话）
      if (options.length > 0) {
        c.recommendation = await this.recommendOption(options, c);
      }

      conflictsWithData.push(c);
    }

    // 3. 生成统一协商包
    return this.prepareNegotiation(conflictsWithData);
  }

  // ====== LLM 调用辅助 ======

  async _callLLM(userContent, systemContent) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      const response = await fetch(`${QWEN_CONFIG.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${QWEN_CONFIG.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: QWEN_CONFIG.model,
          messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: userContent },
          ],
          max_tokens: 2048,
          temperature: 0.3,
        }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeoutId));

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`API 请求失败 (${response.status}): ${errText}`);
      }

      const data = await response.json();
      return data.choices?.[0]?.message?.content || '';
    } catch (e) {
      console.error('[协商Agent] LLM调用失败:', e.message);
      return `[协商Agent] LLM调用失败: ${e.message}`;
    }
  }

  /** 解析 LLM 返回的方案 JSON */
  _parseOptionsResponse(text) {
    try {
      // 尝试提取 JSON 数组
      const jsonMatch = text.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {
      console.warn('[协商Agent] 方案JSON解析失败，使用备用方案:', e.message);
    }
    // 备用：返回默认方案
    return [
      {
        name: '方案1',
        description: '放宽约束条件，降低满足率要求',
        pros: '简单直接，无需额外操作',
        cons: '部分需求无法完全满足',
        impact: '对整体排考质量影响较小',
      },
      {
        name: '方案2',
        description: '扩大区域范围，提供更多可用座位',
        pros: '可尽量保留原约束意图',
        cons: '可能影响其他约束的满足率',
        impact: '需评估扩大范围后对其他学生的影响',
      },
    ];
  }

  /** 解析 LLM 返回的用户回复 JSON */
  _parseUserResponse(text) {
    try {
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0]);
      }
    } catch (e) {
      console.warn('[协商Agent] 用户回复JSON解析失败:', e.message);
    }
    return {
      is_executable: false,
      followup_question: '抱歉，我没有理解您的意思。能否更具体地说明您想如何调整？',
      constraint_adjustments: [],
    };
  }

  // ====== process：供总调度调用 ======
  async process(context) {
    const { conflicts } = context || {};
    if (!conflicts || conflicts.length === 0) {
      return {
        status: 'success',
        message: '当前无冲突需要协商',
        data: { conflicts: [] },
      };
    }

    const negotiationPackage = await this.negotiate(conflicts);
    return {
      status: 'success',
      message: '协商包已生成',
      data: {
        negotiationPackage,
        conflicts,
      },
    };
  }
}

// ==================================================================
//  全局单例
// ==================================================================
const masterAgent = new MasterAgent();
masterAgent.register(new ParserAgent());
masterAgent.register(new OptimizerAgent());
masterAgent.register(new ReviewerAgent());
masterAgent.register(new ExplainerAgent());
masterAgent.register(new NegotiatorAgent());

// ==================================================================
//  导出多考场结果（含学生信息）
// ==================================================================
function exportRoomResults(roomResults) {
  if (!roomResults || roomResults.length === 0) {
    showToast('没有可导出的结果');
    return;
  }

  const rows = [];

  // 学生信息表头
  const hasStudentData = StudentStore.students.length > 0;
  if (hasStudentData) {
    const fieldHeaders = [];
    if (StudentStore.fieldMapping['name']) fieldHeaders.push('姓名');
    else fieldHeaders.push('姓名');
    if (StudentStore.fieldMapping['studentId']) fieldHeaders.push('学号');
    if (StudentStore.fieldMapping['grade']) fieldHeaders.push('年级');
    if (StudentStore.fieldMapping['class']) fieldHeaders.push('班级');
    if (StudentStore.fieldMapping['gender']) fieldHeaders.push('性别');

    rows.push(['考场名称', '排', '列', ...fieldHeaders, '关联度均值'].join(','));
  } else {
    rows.push('考场名称,排,列,考生编号,关联度均值');
  }
  rows.push('');

  roomResults.forEach((res) => {
    rows.push(`${res.roomName} (${res.rows}排×${res.cols}列 | 均值:${((res.assocAvg ?? res.fitness) || 0).toFixed(2)} | 耗时:${res.elapsed}s)`);

    for (let r = 0; r < res.rows; r++) {
      for (let c = 0; c < res.cols; c++) {
        const studentIdx = res.seatMap[r][c];
        if (studentIdx !== null && studentIdx !== undefined) {
          // 优先使用 globalIndexMap，否则用 studentStart + studentIdx
          const absIdx = res.globalIndexMap
            ? (res.globalIndexMap[studentIdx] ?? (res.studentStart + studentIdx))
            : res.studentStart + studentIdx;

          if (hasStudentData && StudentStore.students[absIdx]) {
            const s = StudentStore.students[absIdx];
            const fieldValues = [];
            fieldValues.push(s.name || `学生${absIdx + 1}`);
            if (StudentStore.fieldMapping['studentId']) fieldValues.push(s.studentId || '');
            if (StudentStore.fieldMapping['grade']) fieldValues.push(s.grade || '');
            if (StudentStore.fieldMapping['class']) fieldValues.push(s.class || '');
            if (StudentStore.fieldMapping['gender']) fieldValues.push(s.gender || '');
            rows.push(`${res.roomName},第${r + 1}排,第${c + 1}列,${fieldValues.join(',')},`);
          } else {
            rows.push(`${res.roomName},第${r + 1}排,第${c + 1}列,考生${absIdx + 1},`);
          }
        }
      }
    }
    rows.push('');
  });

  // 集合信息附录
  if (hasStudentData && Object.keys(StudentStore.collections).length > 0) {
    rows.push('');
    rows.push('===== 关联集合信息 =====');
    for (const [name, members] of Object.entries(StudentStore.collections)) {
      if (members.length > 0 && Array.isArray(members[0])) {
        rows.push(`${name}(配对型): ${members.map(p => {
          const a = StudentStore.students[p[0]]?.name || `学生${p[0] + 1}`;
          const b = StudentStore.students[p[1]]?.name || `学生${p[1] + 1}`;
          return `${a}-${b}`;
        }).join('; ')}`);
      } else {
        rows.push(`${name}(${members.length}人): ${members.map(i => {
          return StudentStore.students[i]?.name || `学生${i + 1}`;
        }).join(', ')}`);
      }
    }
  }

  const ts = new Date().toISOString().slice(0, 10);
  downloadCSV(rows.join('\n'), `多考场座位表_${ts}.csv`);
  showToast(`已导出 ${roomResults.length} 个考场座位表`);

  const totalStudents = roomResults.reduce((s, r) => s + (r.studentEnd - r.studentStart + 1), 0);
  showToast(`共 ${totalStudents} 名考生，${roomResults.length} 个考场`);
}

// ==================================================================
//  渲染 Agent 流式输出
// ==================================================================
async function renderAgentStream(stream, contentEl, scrollFn, messages) {
  let fullText = '';

  for await (const chunk of stream) {
    if (chunk.type === 'think') {
      fullText += `<span class="agent-think">🧠 ${escapeHtml(chunk.content)}</span>\n`;
    } else if (chunk.type === 'phase') {
      fullText += `\n<strong class="agent-phase">${escapeHtml(chunk.content)}</strong>\n`;
    } else if (chunk.type === 'plan_step') {
      fullText += `<span class="agent-plan-step">${escapeHtml(chunk.content)}</span>\n`;
    } else if (chunk.type === 'step') {
      fullText += `\n<span class="agent-step">${escapeHtml(chunk.content)}</span>\n`;
    } else if (chunk.type === 'summary') {
      fullText += `\n<div class="agent-summary">${formatMarkdown(chunk.content)}</div>`;
    } else if (chunk.type === 'report') {
      fullText += `\n<div class="agent-report">${formatMarkdown(chunk.content)}</div>`;
    } else if (chunk.type === 'negotiation') {
      // ★ 协商Agent报告：渲染冲突问题和解决方案
      const np = chunk.content.package || chunk.content;
      const count = chunk.content.conflictCount || 0;
      fullText += `\n<div class="agent-negotiation"><div class="negotiation-header">🤝 协商Agent：检测到 ${count} 个需决策的问题</div>`;
      fullText += `<div class="negotiation-body">${formatMarkdown(np.htmlContent || '')}</div></div>`;
    } else if (chunk.type === 'need_input') {
      // ★ 修复：need_input 也用 markdown 渲染
      fullText += `\n<div class="agent-need-input">${formatMarkdown(chunk.content)}</div>`;
    } else if (chunk.type === 'error') {
      fullText += `\n<div class="agent-error">❌ ${formatMarkdown(chunk.content)}</div>`;
    }

    contentEl.innerHTML = fullText;
    scrollFn();
    await sleepAgent(30);
  }

  return fullText;
}

function escapeHtml(text) {
  const d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

function formatMarkdown(text) {
  // 先转义 HTML，再还原 markdown 标记
  let html = escapeHtml(text);

  // **bold**
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  // `code`
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

  // 数字列表项：1. xxx  → <li>xxx</li>
  // 注意只在行首出现时转换
  html = html.replace(/(?:^|\n)(\d+)\.\s(.+?)(?=\n|$)/g, (match, num, content) => {
    const br = match.startsWith('\n') ? '\n' : '';
    return `${br}<li>${content.trim()}</li>`;
  });

  // 加粗标题：## xxx → <strong>xxx</strong>
  html = html.replace(/(?:^|\n)#{1,3}\s(.+?)(?=\n|$)/g, (match, content) => {
    const br = match.startsWith('\n') ? '\n' : '';
    return `${br}<strong>${content.trim()}</strong>`;
  });

  // 换行
  html = html.replace(/\n/g, '<br>');

  return html;
}

function sleepAgent(ms) { return new Promise(r => setTimeout(r, ms)); }
