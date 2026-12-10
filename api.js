// ============================================================
//  千问 API 客户端（OpenAI 兼容模式）
//  ⚠ 注意：API Key 在前端代码中不安全，仅用于开发调试
// ============================================================

const QWEN_CONFIG = {
  apiKey: 'sk-ws-H.EIYYYHX.bDLe.MEUCIQCQxX7XLV6wL-w0sOb15UTS871IrNV20W9A3fyUAN1GogIgU5_TuVAwBTt3iQaIle-y1txcGQg-nSbNwP4SSIdEzG8',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  model: 'qwen-plus',
  maxTokens: 1024,
  temperature: 0.7,
};

class QwenClient {
  constructor() {
    this.callCount = 0;
    this.maxCalls = 15;
  }

  reset() {
    this.callCount = 0;
  }

  /**
   * 调用千问 API
   * @param {Array<{role:string, content:string}>} messages
   * @returns {Promise<string>} AI 回复内容
   */
  async chat(messages) {
    if (this.callCount >= this.maxCalls) {
      throw new Error(`API 调用次数已达上限 (${this.maxCalls}次)，请重新开始`);
    }

    this.callCount++;

    const response = await fetch(`${QWEN_CONFIG.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${QWEN_CONFIG.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: QWEN_CONFIG.model,
        messages: messages,
        max_tokens: QWEN_CONFIG.maxTokens,
        temperature: QWEN_CONFIG.temperature,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`API 请求失败 (${response.status}): ${errText}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';
    return content.trim();
  }
}

// 全局单例
const qwenClient = new QwenClient();

// ============================================================
//  解析 Agent 专用：对话管理 + 信息提取
// ============================================================

const PARSER_SYSTEM_PROMPT = `你是考场座位排布的助手。你的任务是与用户对话，按以下阶段收集信息：

【阶段1】收集基本参数：
1. 考生总人数
2. 考场个数
3. 每个考场的排数和列数（如果所有考场相同，说一次即可；如果不同，逐一说明）

【阶段2】收集学生关系数据：
4. 基本参数收集完后，**主动询问**用户有没有社团表格、处分记录（含过往考试作弊）、老师指出的关联度数据可以上传。"我们可以通过表格计算学生关联度，请问有没有社团名单、处分记录、或老师特别指出的关联度信息？可以上传 Excel/CSV 表格。"
5. 每次用户上传一个表格后，追问"还有其他表格吗？"。直到用户明确表示"没有了""没有其他表格了"，然后输出阶段2完成 JSON：
  \`\`\`json
  {"phase":"student_info_done","moreToAsk":false}
  \`\`\`

【阶段3】收集约束条件：
6. 关系数据收集完毕后，追问约束条件。**首次询问约束时不要问"还有其他约束吗？"**，直接用自然的方式问"请问有什么特殊约束吗？"。从第二次询问约束开始，每次获得一个约束后再追问"还有其他约束吗？"

约束条件分为静态约束和动态约束两类：

【静态约束】（位置/区域固定，不随排座过程变化）
- 硬性定点："张三只能坐在第1考场第3列第5排"（人和位置都确定）
- 硬性区域："3班学生全部放到第5考场"、"重点班学生坐在前三排"（哪类人确定了，座位范围确定了，但具体谁坐哪没定）
- 软性约束（含"尽可能"、"尽量"、"最好"等词）："近视学生尽可能往前坐"

【动态约束】（关系型约束，在排座过程中动态检查和修复）
① 分离约束："张三和李四不能坐一起"、"张三和李四不能在同一考场"、"张三和李四不能同列"
② 聚合约束："体育生全都坐在一个考场"、"张三和李四必须坐一起（相邻）"
③ 分布约束："每个考场女生不超过5人"、"各班男生人数尽量平均"

⚠ 重要规则：
- 学生表格导入后，系统**自动创建**性别集合（"男生集合"、"女生集合"）和班级集合（如"软件2班集合"）。
- 用户说"男生"/"女生"时，whoType 用 "collection"，whoDescription 用 "男生集合"/"女生集合"。
- 用户说"2班"时，whoType 用 "class"，系统会自动模糊匹配到完整班级名（如"软件2班"）。**不要追问**"2班具体指哪个"，除非存在歧义（如有多个包含"2"的班级）。
- 用户说班级时，whoDescription 保持用户原话即可（如"2班"），不要画蛇添足补全。

规则：
- 用自然的中文与用户对话，友好简洁。
- 从用户的每次回复中提取数字信息。
- 如果信息不完整，追问缺失的部分。一次只问1-2个问题。
- **当你收集齐基本参数（人数、考场、排数列数）后**，在回复末尾附加一个 JSON 块，格式如下：
  \`\`\`json
  {"studentCount":120,"roomCount":3,"rooms":[{"rows":8,"cols":5},{"rows":8,"cols":5},{"rows":8,"cols":5}]}
  \`\`\`
  如果所有考场排布相同，"rooms"数组长度必须等于 roomCount。
- 当用户表示没有更多关系数据时，输出阶段2完成 JSON：
  \`\`\`json
  {"phase":"student_info_done","moreToAsk":false}
  \`\`\`
- 当用户表示没有更多约束时，附加约束 JSON 块：
  \`\`\`json
  {"phase":"constraints_done","constraints":[...],"moreToAsk":false}
  \`\`\`
- 约束 JSON 中每个约束格式：

  【静态约束 - pinpoint/region/soft】：
  \`\`\`json
  {"type":"pinpoint|region|soft","whoDescription":"哪类人","whoType":"name|class|grade|collection|everyone|index","whereDescription":"什么位置","roomIndex":房间序号从0开始,"row":行号从0开始（可选）,"col":列号从0开始（可选）,"regionType":"seat|room|rows|cols|front","rowRange":[起,止]（可选）,"colRange":[起,止]（可选）}
  \`\`\`

  【动态约束 - separation（分离）】：
  \`\`\`json
  {"type":"separation","whoDescription":"张三","whoType":"name","fromWhoDescription":"李四","fromWhoType":"name","distance":{"manhattan":最小曼哈顿距离, "room":true/false, "rowDiff":最小行差, "colDiff":最小列差},"description":"张三和李四不能相邻"}
  \`\`\`
  注意：distance.manhattan 为 1 表示"不能相邻"，为 0 表示不限制；distance.room 为 true 表示必须不同考场；distance.rowDiff 为 1 表示不能同排；distance.colDiff 为 1 表示不能同列。

  【动态约束 - aggregation（聚合）】：
  \`\`\`json
  {"type":"aggregation","whoDescription":"体育生","whoType":"collection","members":["郝明","郑曼颖"],"mode":"adjacent|room","description":"体育生必须坐一起"}
  \`\`\`
  注意：mode="room" 表示在同一考场；mode="adjacent" 表示相邻而坐。
  ⚠ 极其重要：如果用户明确列出了具体学生姓名（如"郝明和郑曼颖"、"萧玲燕、袁雨、付雅花、段帅"），你必须用 members 数组逐一列出，不能把他们合并成一个 whoDescription。members 每个字符串是一个独立姓名，不要用逗号或顿号连接。例如用户说"郝明和郑曼颖座位要相邻"，members 应填 ["郝明","郑曼颖"]。

  【动态约束 - distribution（分布）】：
  \`\`\`json
  {"type":"distribution","whoDescription":"女生","whoType":"collection","mode":"cap|even","maxPerRoom":5,"description":"每个考场女生不超过5人"}
  \`\`\`
  注意：mode="cap" 需要 maxPerRoom 字段；mode="even" 表示各考场该类学生人数尽量均匀分布，不需要额外参数。

- 不要在未收集齐信息时输出 JSON。`;

class ParserSession {
  constructor(knownStudentCount = null) {
    let prompt = PARSER_SYSTEM_PROMPT;
    if (knownStudentCount !== null && knownStudentCount > 0) {
      prompt += `\n\n当前已导入 ${knownStudentCount} 名学生数据（含姓名、学号、年级、班级等）。已建集合: ${Object.keys(StudentStore.collections).join('、') || '(无)'}。请基于此信息引导用户，已知学生数可直接使用无需再问人数。`;
    }
    this.messages = [{ role: 'system', content: prompt }];
    this.extractedData = null;
    this.constraints = [];     // 收集到的约束列表
    this.phase = 'basic';      // 'basic' | 'student_info' | 'constraint'
    this.done = false;
  }

  addUserMessage(text) {
    this.messages.push({ role: 'user', content: text });
  }

  /**
   * 调用 AI，解析回复
   * @returns {Promise<{status:string, reply:string, data?:object, constraints?:Array}>}
   */
  async process() {
    qwenClient.reset();

    while (qwenClient.callCount < qwenClient.maxCalls) {
      const reply = await qwenClient.chat(this.messages);
      this.messages.push({ role: 'assistant', content: reply });

      // 先提取所有 JSON 块
      const allJSONs = this._extractAllJSON(reply);

      // 检查阶段2完成 JSON（student_info_done）
      const studentInfoDoneJSON = allJSONs.find(j => j && j.phase === 'student_info_done');
      if (studentInfoDoneJSON && this.phase === 'student_info') {
        this.phase = 'constraint';
        return { status: 'need_constraints', reply, data: this.extractedData, constraints: [...this.constraints] };
      }

      // 检查约束 JSON
      const constraintJSON = allJSONs.find(j => j && j.constraints !== undefined);

      // 同时检查基本参数 JSON（可能在同一次回复中）
      const basicJSON = allJSONs.find(j => j && j.studentCount && j.rooms);
      if (basicJSON && basicJSON.studentCount && basicJSON.roomCount &&
          basicJSON.rooms && basicJSON.rooms.length === basicJSON.roomCount) {
        this.extractedData = basicJSON;
        // 基本参数收集完 → 进入 student_info 阶段
        if (this.phase === 'basic') {
          this.phase = 'student_info';
        }
      }

      if (constraintJSON) {
        // 收集约束
        this.constraints.push(...(constraintJSON.constraints || []));
        if (constraintJSON.moreToAsk === false) {
          // 约束收集完毕
          this.done = true;
          return {
            status: 'done',
            reply,
            data: this.extractedData,
            constraints: [...this.constraints],
          };
        }
        // 还有更多约束要问
        return { status: 'need_input', reply, data: this.extractedData, constraints: [...this.constraints] };
      }

      // 如果找到了基本参数，需要进入 student_info 阶段
      if (this.phase === 'student_info' && this.extractedData) {
        return { status: 'need_student_info', reply, data: this.extractedData, constraints: [...this.constraints] };
      }

      // 如果处于 constraint 阶段且有基本参数 → 追问约束
      if (this.phase === 'constraint' && this.extractedData) {
        return { status: 'need_constraints', reply, data: this.extractedData, constraints: [...this.constraints] };
      }

      // 信息还不完整，需要用户继续回答
      if (this.phase === 'basic') {
        return { status: 'need_input', reply, data: null };
      }
      if (this.phase === 'student_info') {
        return { status: 'need_input', reply, data: this.extractedData, constraints: [...this.constraints] };
      }
      if (this.phase === 'constraint') {
        return { status: 'need_input', reply, data: this.extractedData, constraints: [...this.constraints] };
      }
    }

    // 达到调用上限，强制结束
    return { status: 'limit', reply: '已达到 API 调用上限，请重新开始对话。', data: this.extractedData, constraints: [...this.constraints] };
  }

  _extractJSON(text) {
    const codeMatch = text.match(/```json\s*([\s\S]*?)\s*```/);
    const jsonStr = codeMatch ? codeMatch[1] : null;
    if (jsonStr) {
      try { return JSON.parse(jsonStr); } catch (e) {}
    }
    const objMatch = text.match(/\{[\s\S]*"studentCount"[\s\S]*"rooms"[\s\S]*\}/);
    if (objMatch) {
      try { return JSON.parse(objMatch[0]); } catch (e) {}
    }
    return null;
  }

  /** 提取回复中所有 JSON 块 */
  _extractAllJSON(text) {
    const results = [];
    // 匹配所有 ```json ... ``` 块
    const codeRegex = /```json\s*([\s\S]*?)\s*```/g;
    let match;
    while ((match = codeRegex.exec(text)) !== null) {
      try { results.push(JSON.parse(match[1])); } catch (e) {}
    }
    // 也尝试匹配裸 JSON
    if (results.length === 0) {
      // 尝试提取 constraint 相关 JSON
      const cMatch = text.match(/\{[\s\S]*"constraints"[\s\S]*\}/);
      if (cMatch) {
        try { results.push(JSON.parse(cMatch[0])); } catch (e) {}
      }
      // 尝试提取基本参数 JSON
      const bMatch = text.match(/\{[\s\S]*"studentCount"[\s\S]*"rooms"[\s\S]*\}/);
      if (bMatch) {
        try { results.push(JSON.parse(bMatch[0])); } catch (e) {}
      }
    }
    return results;
  }

  reset() {
    this.messages = [{ role: 'system', content: PARSER_SYSTEM_PROMPT }];
    this.extractedData = null;
    this.constraints = [];
    this.phase = 'basic';
    this.done = false;
    qwenClient.reset();
  }
}
